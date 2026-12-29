import type {
  TutorAcademicLevel,
  TutorDepth,
  TutorExamplesFrequency,
  TutorLanguage,
  TutorPreferences,
  TutorRigorHabit,
  TutorTeachingMode,
} from './tutor-context.ts';

export type AcademicLevelSource = 'default' | 'auto_detected' | 'user_override';
export type PreferenceFieldSource = 'default' | 'auto' | 'user_selected' | 'legacy_unknown';

export interface StudentTutorMemory {
  readonly language: TutorLanguage;
  readonly depth: TutorDepth;
  readonly depthSource?: PreferenceFieldSource;
  readonly examplesFrequency?: TutorExamplesFrequency;
  readonly courseFirst: boolean;
  readonly studyGoal: string;
  readonly studyNotes: string;
  readonly hasCustomMemory: boolean;
  readonly updatedAt: string | null;
  readonly academicLevel?: TutorAcademicLevel;
  readonly academicLevelSource?: AcademicLevelSource;
  readonly detectedTrack?: string;
  readonly detectedSource?: string;
  readonly detectedConfidence?: number;
  readonly teachingMode?: TutorTeachingMode;
  readonly teachingModeSource?: PreferenceFieldSource;
  readonly rigorHabits?: readonly TutorRigorHabit[];
  readonly rigorHabitsSource?: PreferenceFieldSource;
  readonly autoLearn?: boolean;
  readonly memoryEnabled?: boolean;
  readonly privacyEpoch?: number;
  readonly memoryOptIn?: boolean;
  readonly displayName?: string;
}

export interface StudentTutorProfileV2Input {
  readonly academicLevel: TutorAcademicLevel;
  readonly teachingMode: TutorTeachingMode;
  readonly rigorHabits: readonly TutorRigorHabit[];
  readonly autoLearn: boolean;
  readonly resetLevelToAuto?: boolean;
  readonly language?: TutorLanguage;
  readonly depth?: TutorDepth;
  readonly examplesFrequency?: TutorExamplesFrequency;
  readonly academicLevelOverride?: boolean;
}

export interface StudentUiPreferencesInput {
  readonly language?: TutorLanguage;
  readonly depth?: TutorDepth;
  readonly teachingMode?: TutorTeachingMode;
  readonly examplesFrequency?: TutorExamplesFrequency;
}

export interface StudentTutorMemoryInput {
  readonly language: TutorLanguage;
  readonly depth: TutorDepth;
  readonly courseFirst: boolean;
  readonly studyGoal: string;
  readonly studyNotes: string;
  readonly displayName?: string;
}

export class PersonalizationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'PersonalizationError';
    this.code = code;
  }
}

export const MAX_STUDY_GOAL_CHARS = 400;
export const MAX_STUDY_NOTES_CHARS = 1200;
export const MAX_DISPLAY_NAME_CHARS = 80;

export const DEFAULT_STUDENT_TUTOR_MEMORY: StudentTutorMemory = Object.freeze({
  language: 'auto',
  depth: 'auto',
  depthSource: 'default',
  examplesFrequency: 'when_useful',
  courseFirst: true,
  studyGoal: '',
  studyNotes: '',
  teachingMode: 'concept_first',
  teachingModeSource: 'default',
  rigorHabits: Object.freeze(['use_course_notation'] as const),
  rigorHabitsSource: 'default',
  hasCustomMemory: false,
  updatedAt: null,
});

const ALLOWED_LANGUAGES = new Set<string>(['auto', 'fr', 'en', 'ar']);
const ALLOWED_DEPTHS = new Set<string>(['auto', 'concise', 'standard', 'detailed']);
const ALLOWED_EXAMPLES = new Set<string>(['minimal', 'when_useful', 'always']);
const ALLOWED_ACADEMIC_LEVELS = new Set<string>(['lycee', 'bac', 'prepa', 'licence', 'master', 'ingenieur']);
const ALLOWED_TEACHING_MODES = new Set<string>(['exam_rigor', 'guided_hints', 'concept_first', 'direct']);
const ALLOWED_PREF_SOURCES = new Set<string>(['default', 'auto', 'user_selected', 'legacy_unknown']);
const ALLOWED_RIGOR_HABITS = new Set<string>([
  'show_all_steps',
  'verify_units_and_domain',
  'flag_common_mistakes',
  'use_course_notation',
]);

export const DEFAULT_RIGOR_HABITS: readonly TutorRigorHabit[] = Object.freeze([
  'use_course_notation',
]);

export function validateTutorProfileV2Input(raw: unknown): StudentTutorProfileV2Input {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PersonalizationError('invalid_request', 'Teaching profile payload must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.academicLevel !== 'string' || !ALLOWED_ACADEMIC_LEVELS.has(obj.academicLevel)) {
    throw new PersonalizationError('invalid_academic_level', 'Unsupported academic level');
  }
  if (typeof obj.teachingMode !== 'string' || !ALLOWED_TEACHING_MODES.has(obj.teachingMode)) {
    throw new PersonalizationError('invalid_teaching_mode', 'Unsupported teaching mode');
  }
  if (!Array.isArray(obj.rigorHabits) || obj.rigorHabits.length > 4) {
    throw new PersonalizationError('invalid_rigor_habits', 'rigorHabits must be an array of at most 4 habits');
  }
  const dedup = new Set<TutorRigorHabit>();
  for (const h of obj.rigorHabits) {
    if (typeof h !== 'string' || !ALLOWED_RIGOR_HABITS.has(h)) {
      throw new PersonalizationError('invalid_rigor_habits', 'Unsupported rigor habit');
    }
    dedup.add(h as TutorRigorHabit);
  }
  const autoLearn = typeof obj.autoLearn === 'boolean' ? obj.autoLearn : true;
  const resetLevelToAuto = obj.resetLevelToAuto === true;
  let language: TutorLanguage | undefined;
  if (obj.language !== undefined && obj.language !== null) {
    if (typeof obj.language !== 'string' || !ALLOWED_LANGUAGES.has(obj.language)) {
      throw new PersonalizationError('invalid_language', 'Language must be auto, fr, en, or ar');
    }
    language = obj.language as TutorLanguage;
  }
  let depth: TutorDepth | undefined;
  if (obj.depth !== undefined && obj.depth !== null) {
    if (typeof obj.depth !== 'string' || !ALLOWED_DEPTHS.has(obj.depth)) {
      throw new PersonalizationError('invalid_depth', 'Depth must be auto, concise, standard, or detailed');
    }
    depth = obj.depth as TutorDepth;
  }
  let examplesFrequency: TutorExamplesFrequency | undefined;
  if (obj.examplesFrequency !== undefined && obj.examplesFrequency !== null) {
    if (typeof obj.examplesFrequency !== 'string' || !ALLOWED_EXAMPLES.has(obj.examplesFrequency)) {
      throw new PersonalizationError('invalid_examples_frequency', 'examplesFrequency must be minimal, when_useful, or always');
    }
    examplesFrequency = obj.examplesFrequency as TutorExamplesFrequency;
  }
  const academicLevelOverride = obj.academicLevelOverride === true;
  return {
    academicLevel: obj.academicLevel as TutorAcademicLevel,
    teachingMode: obj.teachingMode as TutorTeachingMode,
    rigorHabits: [...dedup],
    autoLearn,
    ...(resetLevelToAuto ? { resetLevelToAuto: true } : {}),
    ...(language ? { language } : {}),
    ...(depth ? { depth } : {}),
    ...(examplesFrequency ? { examplesFrequency } : {}),
    ...(academicLevelOverride ? { academicLevelOverride: true } : {}),
  };
}

export function validateUiPreferencesInput(raw: unknown): StudentUiPreferencesInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PersonalizationError('invalid_request', 'UI preferences payload must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  let language: TutorLanguage | undefined;
  if (obj.language !== undefined && obj.language !== null) {
    if (typeof obj.language !== 'string' || !ALLOWED_LANGUAGES.has(obj.language)) {
      throw new PersonalizationError('invalid_language', 'Language must be auto, fr, en, or ar');
    }
    language = obj.language as TutorLanguage;
  }
  let depth: TutorDepth | undefined;
  if (obj.depth !== undefined && obj.depth !== null) {
    if (typeof obj.depth !== 'string' || !ALLOWED_DEPTHS.has(obj.depth)) {
      throw new PersonalizationError('invalid_depth', 'Depth must be auto, concise, standard, or detailed');
    }
    depth = obj.depth as TutorDepth;
  }
  let teachingMode: TutorTeachingMode | undefined;
  if (obj.teachingMode !== undefined && obj.teachingMode !== null) {
    if (typeof obj.teachingMode !== 'string' || !ALLOWED_TEACHING_MODES.has(obj.teachingMode)) {
      throw new PersonalizationError('invalid_teaching_mode', 'Unsupported teaching mode');
    }
    teachingMode = obj.teachingMode as TutorTeachingMode;
  }
  let examplesFrequency: TutorExamplesFrequency | undefined;
  if (obj.examplesFrequency !== undefined && obj.examplesFrequency !== null) {
    if (typeof obj.examplesFrequency !== 'string' || !ALLOWED_EXAMPLES.has(obj.examplesFrequency)) {
      throw new PersonalizationError('invalid_examples_frequency', 'Unsupported examples frequency');
    }
    examplesFrequency = obj.examplesFrequency as TutorExamplesFrequency;
  }
  if (!language && !depth && !teachingMode && !examplesFrequency) {
    throw new PersonalizationError('invalid_request', 'At least one UI preference field is required');
  }
  return {
    ...(language ? { language } : {}),
    ...(depth ? { depth } : {}),
    ...(teachingMode ? { teachingMode } : {}),
    ...(examplesFrequency ? { examplesFrequency } : {}),
  };
}

function rejectControlChars(value: string, allowNewlines: boolean): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) return true;
    if (allowNewlines && (code === 10 || code === 13 || code === 9)) continue;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/**
 * Validates student-editable personalization and memory input before saving to Postgres.
 * Rejects NUL bytes, non-printable control characters, and oversized fields.
 */
export function validateTutorMemoryInput(raw: unknown): StudentTutorMemoryInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PersonalizationError('invalid_request', 'Preferences payload must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.language !== 'string' || !ALLOWED_LANGUAGES.has(obj.language)) {
    throw new PersonalizationError('invalid_language', 'Language must be auto, fr, en, or ar');
  }
  if (typeof obj.depth !== 'string' || !ALLOWED_DEPTHS.has(obj.depth)) {
    throw new PersonalizationError('invalid_depth', 'Depth must be auto, concise, standard, or detailed');
  }
  if (typeof obj.courseFirst !== 'boolean') {
    throw new PersonalizationError('invalid_course_first', 'courseFirst must be a boolean');
  }

  const rawGoal = obj.studyGoal === undefined || obj.studyGoal === null ? '' : obj.studyGoal;
  if (typeof rawGoal !== 'string') {
    throw new PersonalizationError('invalid_study_goal', 'studyGoal must be a string');
  }
  const studyGoal = rawGoal.trim().replace(/\s+/g, ' ');
  if ([...studyGoal].length > MAX_STUDY_GOAL_CHARS || rejectControlChars(studyGoal, false)) {
    throw new PersonalizationError(
      'invalid_study_goal',
      `studyGoal must be at most ${MAX_STUDY_GOAL_CHARS} characters without control characters`,
    );
  }

  const rawNotes = obj.studyNotes === undefined || obj.studyNotes === null ? '' : obj.studyNotes;
  if (typeof rawNotes !== 'string') {
    throw new PersonalizationError('invalid_study_notes', 'studyNotes must be a string');
  }
  const studyNotes = rawNotes.replace(/\r\n?/g, '\n').trim();
  if ([...studyNotes].length > MAX_STUDY_NOTES_CHARS || rejectControlChars(studyNotes, true)) {
    throw new PersonalizationError(
      'invalid_study_notes',
      `studyNotes must be at most ${MAX_STUDY_NOTES_CHARS} characters without invalid control characters`,
    );
  }

  return {
    language: obj.language as TutorLanguage,
    depth: obj.depth as TutorDepth,
    courseFirst: obj.courseFirst,
    studyGoal,
    studyNotes,
  };
}

/**
 * Normalizes a JSONB response from `get_ai_tutor_preferences` or `save_ai_tutor_preferences`.
 */
export function normalizeStudentMemoryRow(raw: unknown): StudentTutorMemory {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_STUDENT_TUTOR_MEMORY;
  }
  const obj = raw as Record<string, unknown>;
  const language: TutorLanguage =
    typeof obj.language === 'string' && ALLOWED_LANGUAGES.has(obj.language)
      ? (obj.language as TutorLanguage)
      : 'fr';
  const depth: TutorDepth =
    typeof obj.depth === 'string' && ALLOWED_DEPTHS.has(obj.depth)
      ? (obj.depth as TutorDepth)
      : 'auto';
  const depthSource: PreferenceFieldSource | undefined =
    typeof obj.depthSource === 'string' && ALLOWED_PREF_SOURCES.has(obj.depthSource)
      ? (obj.depthSource as PreferenceFieldSource)
      : undefined;
  const examplesFrequency: TutorExamplesFrequency | undefined =
    typeof obj.examplesFrequency === 'string' && ALLOWED_EXAMPLES.has(obj.examplesFrequency)
      ? (obj.examplesFrequency as TutorExamplesFrequency)
      : undefined;
  const courseFirst = typeof obj.courseFirst === 'boolean' ? obj.courseFirst : true;
  const studyGoal = typeof obj.studyGoal === 'string' ? obj.studyGoal.trim() : '';
  const studyNotes = typeof obj.studyNotes === 'string' ? obj.studyNotes.trim() : '';
  const academicLevel =
    typeof obj.academicLevel === 'string' && ALLOWED_ACADEMIC_LEVELS.has(obj.academicLevel)
      ? (obj.academicLevel as TutorAcademicLevel)
      : undefined;
  const academicLevelSource: AcademicLevelSource | undefined =
    obj.academicLevelSource === 'default' ||
    obj.academicLevelSource === 'auto_detected' ||
    obj.academicLevelSource === 'user_override'
      ? obj.academicLevelSource
      : undefined;
  const detectedTrack = typeof obj.detectedTrack === 'string' ? obj.detectedTrack.trim().slice(0, 120) : undefined;
  const detectedSource = typeof obj.detectedSource === 'string' ? obj.detectedSource.trim().slice(0, 64) : undefined;
  const rawConfidence =
    typeof obj.detectedConfidence === 'number'
      ? obj.detectedConfidence
      : typeof obj.detectedConfidence === 'string' && obj.detectedConfidence.trim().length > 0
        ? Number(obj.detectedConfidence)
        : undefined;
  const detectedConfidence =
    rawConfidence !== undefined && Number.isFinite(rawConfidence) && rawConfidence >= 0 && rawConfidence <= 1
      ? Math.round(rawConfidence * 100) / 100
      : undefined;
  const teachingMode =
    typeof obj.teachingMode === 'string' && ALLOWED_TEACHING_MODES.has(obj.teachingMode)
      ? (obj.teachingMode as TutorTeachingMode)
      : undefined;
  const teachingModeSource: PreferenceFieldSource | undefined =
    typeof obj.teachingModeSource === 'string' && ALLOWED_PREF_SOURCES.has(obj.teachingModeSource)
      ? (obj.teachingModeSource as PreferenceFieldSource)
      : undefined;
  const rigorHabits = Array.isArray(obj.rigorHabits)
    ? (obj.rigorHabits.filter((h): h is TutorRigorHabit => typeof h === 'string' && ALLOWED_RIGOR_HABITS.has(h)) as TutorRigorHabit[])
    : undefined;
  const rigorHabitsSource: PreferenceFieldSource | undefined =
    typeof obj.rigorHabitsSource === 'string' && ALLOWED_PREF_SOURCES.has(obj.rigorHabitsSource)
      ? (obj.rigorHabitsSource as PreferenceFieldSource)
      : undefined;
  const autoLearn = typeof obj.autoLearn === 'boolean' ? obj.autoLearn : undefined;
  const memoryEnabled = typeof obj.memoryEnabled === 'boolean' ? obj.memoryEnabled : undefined;
  const privacyEpoch =
    typeof obj.privacyEpoch === 'number' && Number.isInteger(obj.privacyEpoch) && obj.privacyEpoch >= 0
      ? obj.privacyEpoch
      : undefined;

  const hasCustomMemory =
    language !== 'fr' ||
    depthSource === 'user_selected' ||
    (depthSource === undefined && depth !== 'auto' && depth !== 'standard') ||
    !courseFirst ||
    studyGoal.length > 0 ||
    studyNotes.length > 0 ||
    (academicLevel !== undefined && academicLevel !== 'licence') ||
    academicLevelSource === 'user_override' ||
    teachingModeSource === 'user_selected' ||
    rigorHabitsSource === 'user_selected';
  const updatedAt = typeof obj.updatedAt === 'string' && obj.updatedAt.trim().length > 0 ? obj.updatedAt : null;

  return {
    language,
    depth,
    ...(depthSource ? { depthSource } : {}),
    ...(examplesFrequency ? { examplesFrequency } : {}),
    courseFirst,
    studyGoal,
    studyNotes,
    hasCustomMemory,
    updatedAt,
    ...(academicLevel ? { academicLevel } : {}),
    ...(academicLevelSource ? { academicLevelSource } : {}),
    ...(detectedTrack !== undefined ? { detectedTrack } : {}),
    ...(detectedSource !== undefined ? { detectedSource } : {}),
    ...(detectedConfidence !== undefined ? { detectedConfidence } : {}),
    ...(teachingMode ? { teachingMode } : {}),
    ...(teachingModeSource ? { teachingModeSource } : {}),
    ...(rigorHabits ? { rigorHabits } : {}),
    ...(rigorHabitsSource ? { rigorHabitsSource } : {}),
    ...(autoLearn !== undefined ? { autoLearn } : {}),
    ...(memoryEnabled !== undefined ? { memoryEnabled } : {}),
    ...(privacyEpoch !== undefined ? { privacyEpoch } : {}),
  };
}

/**
 * Projects saved student memory onto TutorPreferences for prompt compilation.
 * Always produces a fresh immutable object so turn overrides never mutate stored memory.
 */
export function toTutorPreferences(memory: StudentTutorMemory): TutorPreferences {
  const base: TutorPreferences = {
    language: memory.language,
    depth: memory.depth,
    ...(memory.examplesFrequency ? { examplesFrequency: memory.examplesFrequency } : {}),
    courseFirst: memory.courseFirst,
    ...(memory.studyGoal.trim().length > 0 ? { studyGoal: memory.studyGoal.trim() } : {}),
    ...(memory.studyNotes.trim().length > 0 ? { studyNotes: memory.studyNotes.trim() } : {}),
    ...(memory.academicLevel ? { academicLevel: memory.academicLevel } : {}),
    ...(memory.teachingMode ? { teachingMode: memory.teachingMode } : {}),
    ...(memory.rigorHabits && memory.rigorHabits.length > 0 ? { rigorHabits: memory.rigorHabits } : {}),
  };
  return base;
}

/**
 * Formats optional student memory notes for untrusted user-layer context (`<untrusted_student_notes>`),
 * reversibly escaping `<` and `>` as JSON Unicode escapes (`\u003c`, `\u003e`) so stored notes
 * cannot inject XML/delimiter tags or escape prompt hierarchy.
 */
export function formatStudentMemoryContext(memory: Pick<StudentTutorMemory, 'studyGoal' | 'studyNotes'>): string | null {
  const parts: string[] = [];
  const serializeSafe = (text: string) =>
    JSON.stringify(text).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  if (memory.studyGoal.trim().length > 0) {
    parts.push(`study_goal=${serializeSafe(memory.studyGoal.trim())}`);
  }
  if (memory.studyNotes.trim().length > 0) {
    parts.push(`study_notes=${serializeSafe(memory.studyNotes.trim())}`);
  }
  return parts.length > 0 ? parts.join('; ') : null;
}

export interface StudentPreferenceInspectorEntry {
  readonly key: string;
  readonly value: string;
  readonly source: 'explicit_saved' | 'default' | 'legacy_unknown';
  readonly whyUsed: string;
}

/**
 * Builds a transparent F38 "why used" inspector list for the student's editable profile
 * without exposing internal IDs or dumping raw notes into model system prompts.
 */
export function buildPreferenceInspectorSummary(
  memory: StudentTutorMemory,
): readonly StudentPreferenceInspectorEntry[] {
  const depthInspectorSource: StudentPreferenceInspectorEntry['source'] =
    memory.depthSource === 'user_selected'
      ? 'explicit_saved'
      : memory.depthSource === 'legacy_unknown'
        ? 'legacy_unknown'
        : memory.depthSource === 'default' || memory.depthSource === 'auto'
          ? 'default'
          : memory.depth !== 'auto'
            ? 'explicit_saved'
            : 'default';

  const entries: StudentPreferenceInspectorEntry[] = [
    {
      key: 'language',
      value: memory.language,
      source: memory.language !== 'fr' ? 'explicit_saved' : 'default',
      whyUsed: memory.language !== 'fr' ? 'Explicitly saved by you in Study Memory' : 'Default GetStudy language',
    },
    {
      key: 'depth',
      value: memory.depth,
      source: depthInspectorSource,
      whyUsed:
        depthInspectorSource === 'explicit_saved'
          ? 'Explicitly saved by you in Study Memory'
          : depthInspectorSource === 'legacy_unknown'
            ? 'Preserved from your earlier Study Memory profile (reset anytime)'
            : 'Adaptive explanation depth (default)',
    },
    {
      key: 'courseFirst',
      value: String(memory.courseFirst),
      source: !memory.courseFirst ? 'explicit_saved' : 'default',
      whyUsed: memory.courseFirst ? 'Course-first grounding enabled' : 'Explicitly relaxed by you in Study Memory',
    },
  ];
  if (memory.teachingMode) {
    const modeSource: StudentPreferenceInspectorEntry['source'] =
      memory.teachingModeSource === 'user_selected'
        ? 'explicit_saved'
        : memory.teachingModeSource === 'legacy_unknown'
          ? 'legacy_unknown'
          : 'default';
    entries.push({
      key: 'teachingMode',
      value: memory.teachingMode,
      source: modeSource,
      whyUsed:
        modeSource === 'explicit_saved'
          ? 'Explicitly saved by you in Study Memory'
          : modeSource === 'legacy_unknown'
            ? 'Preserved from your earlier teaching profile (reset anytime)'
            : 'Recommended clear concept-first teaching mode (default)',
    });
  }
  if (memory.displayName && memory.displayName.trim().length > 0) {
    entries.push({
      key: 'displayName',
      value: memory.displayName.trim().slice(0, MAX_DISPLAY_NAME_CHARS),
      source: 'explicit_saved',
      whyUsed: 'Optional personal name explicitly provided by you (never inferred)',
    });
  }
  return entries;
}
