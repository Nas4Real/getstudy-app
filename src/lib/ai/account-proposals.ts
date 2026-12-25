import {
  ALLOWED_CHAPTER_DIFFICULTIES,
  ALLOWED_CHAPTER_LEVELS,
  ALLOWED_KINDS,
  ALLOWED_PRIORITIES,
  ALLOWED_SESSION_KINDS,
  AccountProposalError,
  HEX_COLOR_RE,
  REQ_ID_RE,
  UNSUPPORTED_WORKSPACE_OPERATIONS,
  canonicalProposalPayloadJson,
  computeProposalPayloadSha256,
  deriveSingleLineSummary,
  evaluateProposalConfirmPolicy,
  hasNullOrBadControl,
  localWallClockToUtcIso,
  parseUtcWholeSecondsIso,
  todayDateInTimeZone,
  validateCalendarDate,
  validateOptionalUuid,
  validateProposalConfirmInput,
  validateTimeZone,
  type ActionProposalKind,
  type ActionProposalStatus,
  type CanonicalProposalPayload,
  type ChapterProposalPayload,
  type DecomposeTaskProposalPayload,
  type DraftPromptContext,
  type DraftProposalSuggestion,
  type DraftSubjectOption,
  type ExamProposalPayload,
  type FlashcardProposalPayload,
  type ProposalConfirmPolicyInput,
  type RefineTaskProposalPayload,
  type SessionProposalPayload,
  type SubjectProposalPayload,
  type TaskProposalPayload,
  type ValidatedProposalInput,
} from './proposals/core.ts';
export {
  AccountProposalError,
  UNSUPPORTED_WORKSPACE_OPERATIONS,
  canonicalProposalPayloadJson,
  computeProposalPayloadSha256,
  evaluateProposalConfirmPolicy,
  localWallClockToUtcIso,
  todayDateInTimeZone,
  validateProposalConfirmInput,
  type ActionProposalKind,
  type ActionProposalStatus,
  type CanonicalProposalPayload,
  type ChapterProposalPayload,
  type DecomposeTaskProposalPayload,
  type DraftPromptContext,
  type DraftProposalSuggestion,
  type DraftSubjectOption,
  type ExamProposalPayload,
  type FlashcardProposalPayload,
  type ProposalConfirmPolicyInput,
  type RefineTaskProposalPayload,
  type SessionProposalPayload,
  type SubjectProposalPayload,
  type TaskProposalPayload,
  type ValidatedProposalInput,
};
export {
  buildDraftActionProposalFromPrompt,
  evaluateWorkspaceFastPathGate,
  extractExplicitMentionedSubjectName,
  parseWorkspaceQuickDraftV83,
  type WorkspaceNarrowParseResult,
} from './proposals/prompt-draft.ts';

interface ValidatedActionPayload {
  readonly payload: CanonicalProposalPayload;
  readonly defaultSummary: string;
}

type ActionPayloadValidator = (p: Record<string, unknown>) => ValidatedActionPayload;

function validateRequiredText(
  value: unknown,
  opts: {
    readonly errorCode: string;
    readonly message: string;
    readonly maxCodepoints: number;
    readonly allowNewlines: boolean;
  },
): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  const len = [...trimmed].length;
  if (len < 1 || len > opts.maxCodepoints || hasNullOrBadControl(trimmed, opts.allowNewlines)) {
    throw new AccountProposalError(opts.errorCode, opts.message);
  }
  return trimmed;
}

function validateOptionalText(
  value: unknown,
  opts: {
    readonly errorCode: string;
    readonly typeMessage: string;
    readonly lengthMessage: string;
    readonly maxCodepoints: number;
    readonly allowNewlines: boolean;
  },
): string {
  const raw = value === undefined || value === null ? '' : value;
  if (typeof raw !== 'string') {
    throw new AccountProposalError(opts.errorCode, opts.typeMessage);
  }
  const trimmed = raw.trim();
  if ([...trimmed].length > opts.maxCodepoints || hasNullOrBadControl(trimmed, opts.allowNewlines)) {
    throw new AccountProposalError(opts.errorCode, opts.lengthMessage);
  }
  return trimmed;
}

function validateOptionalNullableText(
  value: unknown,
  opts: {
    readonly errorCode: string;
    readonly typeMessage: string;
    readonly lengthMessage: string;
    readonly maxCodepoints: number;
    readonly allowNewlines: boolean;
  },
): string | null {
  const trimmed = validateOptionalText(value, opts);
  return trimmed.length > 0 ? trimmed : null;
}

function validateTaskFields(
  p: Record<string, unknown>,
  titleMessage = 'Task title must be 1..240 characters',
): TaskProposalPayload {
  const title = validateRequiredText(p.title, {
    errorCode: 'invalid_task_title',
    message: titleMessage,
    maxCodepoints: 240,
    allowNewlines: false,
  });
  const dueDate = validateCalendarDate(p.dueDate, 'invalid_due_date');
  const priority = p.priority === undefined || p.priority === null ? 'medium' : p.priority;
  if (typeof priority !== 'string' || !ALLOWED_PRIORITIES.has(priority)) {
    throw new AccountProposalError('invalid_priority', 'Priority must be high, medium, or low');
  }
  const subjectId = validateOptionalUuid(p.subjectId, 'invalid_subject_id');
  const description = validateOptionalNullableText(p.description, {
    errorCode: 'invalid_description',
    typeMessage: 'Description must be a string',
    lengthMessage: 'Description exceeds 2000 characters',
    maxCodepoints: 2000,
    allowNewlines: true,
  });
  return {
    description,
    dueDate,
    priority: priority as 'high' | 'medium' | 'low',
    subjectId,
    title,
  };
}

export function validateCreateTaskProposalPayload(p: Record<string, unknown>): ValidatedActionPayload {
  const payload = validateTaskFields(p);
  return {
    payload,
    defaultSummary: deriveSingleLineSummary('Create task: ', `${payload.title} (${payload.dueDate})`, 200),
  };
}

export function validateRefineTaskProposalPayload(p: Record<string, unknown>): ValidatedActionPayload {
  const targetTaskId = validateOptionalUuid(p.targetTaskId, 'invalid_target_task_id');
  if (!targetTaskId) {
    throw new AccountProposalError('invalid_target_task_id', 'targetTaskId UUID is required for refine_task');
  }
  const task = validateTaskFields(p);
  const payload: RefineTaskProposalPayload = {
    description: task.description,
    dueDate: task.dueDate,
    priority: task.priority,
    subjectId: task.subjectId,
    targetTaskId,
    title: task.title,
  };
  return {
    payload,
    defaultSummary: deriveSingleLineSummary('Refine task: ', `${task.title} (${task.dueDate})`, 200),
  };
}

export function validateDecomposeTaskProposalPayload(p: Record<string, unknown>): ValidatedActionPayload {
  const parentTaskId = validateOptionalUuid(p.parentTaskId, 'invalid_parent_task_id');
  if (!parentTaskId) {
    throw new AccountProposalError('invalid_parent_task_id', 'parentTaskId UUID is required for decompose_task');
  }
  if (!Array.isArray(p.subtasks) || p.subtasks.length < 1 || p.subtasks.length > 8) {
    throw new AccountProposalError('invalid_subtasks', 'decompose_task requires 1..8 concrete subtasks');
  }
  const subtasks: TaskProposalPayload[] = [];
  for (const rawSub of p.subtasks) {
    if (!rawSub || typeof rawSub !== 'object' || Array.isArray(rawSub)) {
      throw new AccountProposalError('invalid_subtasks', 'Each subtask must be an object');
    }
    subtasks.push(validateTaskFields(rawSub as Record<string, unknown>, 'Subtask title must be 1..240 characters'));
  }
  return {
    payload: { parentTaskId, subtasks },
    defaultSummary: deriveSingleLineSummary('Decompose task: ', `${subtasks.length} concrete subtasks`, 200),
  };
}

export function validateSessionOrExamProposalPayload(
  p: Record<string, unknown>,
  actionKind: 'create_session' | 'create_exam',
): ValidatedActionPayload {
  const title = validateRequiredText(p.title, {
    errorCode: 'invalid_session_title',
    message: 'Session title must be 1..240 characters',
    maxCodepoints: 240,
    allowNewlines: false,
  });
  const defaultKind = actionKind === 'create_exam' ? 'exam' : 'revision';
  const kind = p.kind === undefined || p.kind === null ? defaultKind : p.kind;
  if (actionKind === 'create_exam' && kind !== 'exam') {
    throw new AccountProposalError('invalid_session_kind', 'create_exam requires kind to be exam');
  }
  if (typeof kind !== 'string' || !ALLOWED_SESSION_KINDS.has(kind)) {
    throw new AccountProposalError('invalid_session_kind', 'Session kind must be revision, university, or exam');
  }
  const subjectId = validateOptionalUuid(p.subjectId, 'subject_required_for_session');
  if (!subjectId) {
    throw new AccountProposalError('subject_required_for_session', 'A subject is required to schedule a session');
  }
  const starts = parseUtcWholeSecondsIso(p.startsAt, 'invalid_session_times');
  const ends = parseUtcWholeSecondsIso(p.endsAt, 'invalid_session_times');
  const durationMs = ends.ms - starts.ms;
  if (durationMs < 60_000 || durationMs > 24 * 60 * 60 * 1000) {
    throw new AccountProposalError('invalid_session_times', 'Session duration must be between 1 minute and 24 hours');
  }
  const timeZone = validateTimeZone(p.timeZone);
  const room = validateOptionalNullableText(p.room, {
    errorCode: 'invalid_room',
    typeMessage: 'Room must be a string',
    lengthMessage: 'Room exceeds 240 characters',
    maxCodepoints: 240,
    allowNewlines: false,
  });
  const description = validateOptionalNullableText(p.description, {
    errorCode: 'invalid_description',
    typeMessage: 'Description must be a string',
    lengthMessage: 'Description exceeds 2000 characters',
    maxCodepoints: 2000,
    allowNewlines: true,
  });
  const payload: SessionProposalPayload = {
    description,
    endsAt: ends.iso,
    kind: kind as 'revision' | 'university' | 'exam',
    room,
    startsAt: starts.iso,
    subjectId,
    timeZone,
    title,
  };
  return {
    payload,
    defaultSummary: deriveSingleLineSummary(`Schedule ${kind}: `, title, 200),
  };
}

function validateFlashcardChapterNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 999) {
    throw new AccountProposalError('invalid_chapter_number', 'chapterNumber must be an integer between 1 and 999');
  }
  return value;
}

function validateFlashcardTags(value: unknown): string[] {
  if (value === undefined || value === null) return ['Active Recall'];
  if (!Array.isArray(value) || value.length > 12) {
    throw new AccountProposalError('invalid_flashcard_tags', 'tags must be an array of at most 12 strings');
  }
  const cleaned: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new AccountProposalError('invalid_flashcard_tags', 'Each tag must be a string');
    }
    const trimmed = item.trim();
    if ([...trimmed].length < 1 || [...trimmed].length > 64 || hasNullOrBadControl(trimmed, false)) {
      throw new AccountProposalError('invalid_flashcard_tags', 'Each tag must be 1..64 valid characters');
    }
    cleaned.push(trimmed);
  }
  return cleaned.length > 0 ? cleaned : ['Active Recall'];
}

export function validateFlashcardProposalPayload(p: Record<string, unknown>): ValidatedActionPayload {
  const front = validateRequiredText(p.front, {
    errorCode: 'invalid_flashcard_front',
    message: 'Flashcard front must be 1..2000 characters',
    maxCodepoints: 2000,
    allowNewlines: true,
  });
  const back = validateRequiredText(p.back, {
    errorCode: 'invalid_flashcard_back',
    message: 'Flashcard back must be 1..4000 characters',
    maxCodepoints: 4000,
    allowNewlines: true,
  });
  const formula = validateOptionalNullableText(p.formula, {
    errorCode: 'invalid_flashcard_formula',
    typeMessage: 'Formula must be a string',
    lengthMessage: 'Formula exceeds 500 characters',
    maxCodepoints: 500,
    allowNewlines: false,
  });
  const note = validateOptionalText(p.note, {
    errorCode: 'invalid_flashcard_note',
    typeMessage: 'Note must be a string',
    lengthMessage: 'Note exceeds 4000 characters',
    maxCodepoints: 4000,
    allowNewlines: true,
  });
  const subjectId = validateOptionalUuid(p.subjectId, 'invalid_subject_id');
  const chapterNumber = validateFlashcardChapterNumber(p.chapterNumber);
  const tags = validateFlashcardTags(p.tags);

  return {
    payload: { back, chapterNumber, formula, front, note, subjectId, tags },
    defaultSummary: deriveSingleLineSummary('Create flashcard: ', front, 80),
  };
}

export function validateCreateSubjectProposalPayload(p: Record<string, unknown>): ValidatedActionPayload {
  const name = validateRequiredText(p.name, {
    errorCode: 'invalid_subject_name',
    message: 'Subject name must be 1..120 characters',
    maxCodepoints: 120,
    allowNewlines: false,
  });

  let coefficient = 3;
  if (p.coefficient !== undefined && p.coefficient !== null) {
    if (typeof p.coefficient !== 'number' || !Number.isFinite(p.coefficient)) {
      throw new AccountProposalError('invalid_subject_coefficient', 'Coefficient must be a finite number between 0.5 and 20');
    }
    if (p.coefficient < 0.5 || p.coefficient > 20) {
      throw new AccountProposalError('invalid_subject_coefficient', 'Coefficient must be between 0.5 and 20');
    }
    coefficient = Math.round(p.coefficient * 2) / 2;
  }

  let color = '#3B82F6';
  if (p.color !== undefined && p.color !== null) {
    if (typeof p.color !== 'string') {
      throw new AccountProposalError('invalid_subject_color', 'Color must be a #RRGGBB hex string');
    }
    const trimmedColor = p.color.trim().toUpperCase();
    if (!HEX_COLOR_RE.test(trimmedColor)) {
      throw new AccountProposalError('invalid_subject_color', 'Color must be a #RRGGBB hex string');
    }
    color = trimmedColor;
  }

  const professor = validateOptionalNullableText(p.professor, {
    errorCode: 'invalid_subject_professor',
    typeMessage: 'Professor must be a string',
    lengthMessage: 'Professor exceeds 240 characters',
    maxCodepoints: 240,
    allowNewlines: false,
  });

  const payload: SubjectProposalPayload = {
    coefficient,
    color,
    name,
    professor,
  };
  return {
    payload,
    defaultSummary: deriveSingleLineSummary('Create subject: ', name, 120),
  };
}

export function validateCreateChapterProposalPayload(p: Record<string, unknown>): ValidatedActionPayload {
  if (typeof p.subjectId !== 'string' || p.subjectId.trim().length === 0) {
    throw new AccountProposalError('subject_required_for_chapter', 'A subject is required to create a chapter');
  }
  const subjectId = validateOptionalUuid(p.subjectId, 'invalid_subject_id');
  if (!subjectId) {
    throw new AccountProposalError('subject_required_for_chapter', 'A subject is required to create a chapter');
  }

  const title = validateRequiredText(p.title, {
    errorCode: 'invalid_chapter_title',
    message: 'Chapter title must be 1..240 characters',
    maxCodepoints: 240,
    allowNewlines: false,
  });

  let number: number | null = null;
  if (p.number !== undefined && p.number !== null) {
    if (typeof p.number !== 'number' || !Number.isSafeInteger(p.number) || p.number < 1 || p.number > 999) {
      throw new AccountProposalError('invalid_chapter_number', 'Chapter number must be an integer between 1 and 999');
    }
    number = p.number;
  }

  let level: ChapterProposalPayload['level'] = 'not_started';
  if (p.level !== undefined && p.level !== null) {
    if (typeof p.level !== 'string' || !ALLOWED_CHAPTER_LEVELS.has(p.level.trim())) {
      throw new AccountProposalError('invalid_chapter_level', 'Invalid chapter mastery level');
    }
    level = p.level.trim() as ChapterProposalPayload['level'];
  }

  let difficulty: ChapterProposalPayload['difficulty'] = null;
  if (p.difficulty !== undefined && p.difficulty !== null) {
    if (typeof p.difficulty !== 'string' || !ALLOWED_CHAPTER_DIFFICULTIES.has(p.difficulty.trim())) {
      throw new AccountProposalError('invalid_chapter_difficulty', 'Difficulty must be easy, medium, or hard');
    }
    difficulty = p.difficulty.trim() as 'easy' | 'medium' | 'hard';
  }

  let description: string | null = null;
  if (p.description !== undefined && p.description !== null) {
    if (typeof p.description !== 'string') {
      throw new AccountProposalError('invalid_description', 'Description must be a string');
    }
    const normalized = p.description.replace(/\r\n?/g, '\n').trim();
    if ([...normalized].length > 2000 || hasNullOrBadControl(normalized, true)) {
      throw new AccountProposalError('invalid_description', 'Description exceeds 2000 characters or contains invalid characters');
    }
    description = normalized.length > 0 ? normalized : null;
  }

  const payload: ChapterProposalPayload = {
    description,
    difficulty,
    level,
    number,
    subjectId,
    title,
  };
  return {
    payload,
    defaultSummary: deriveSingleLineSummary('Create chapter: ', number !== null ? `Ch. ${number} — ${title}` : title, 160),
  };
}

const PROPOSAL_ACTION_VALIDATORS: Readonly<Record<ActionProposalKind, ActionPayloadValidator>> = {
  create_task: validateCreateTaskProposalPayload,
  refine_task: validateRefineTaskProposalPayload,
  decompose_task: validateDecomposeTaskProposalPayload,
  create_session: (p) => validateSessionOrExamProposalPayload(p, 'create_session'),
  create_exam: (p) => validateSessionOrExamProposalPayload(p, 'create_exam'),
  create_flashcard: validateFlashcardProposalPayload,
  create_subject: validateCreateSubjectProposalPayload,
  create_chapter: validateCreateChapterProposalPayload,
};

/**
 * Validates and canonicalizes a proposal payload, summary, and idempotency key.
 * Guarantees 1:1 parity with Postgres `create_ai_action_proposal`.
 */
export function validateProposalInput(raw: unknown): ValidatedProposalInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AccountProposalError('invalid_request', 'Proposal request must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.actionKind === 'string' && UNSUPPORTED_WORKSPACE_OPERATIONS.has(obj.actionKind)) {
    throw new AccountProposalError('operation_disabled', `Workspace operation ${obj.actionKind} is disabled`);
  }
  if (typeof obj.actionKind !== 'string' || !ALLOWED_KINDS.has(obj.actionKind)) {
    throw new AccountProposalError(
      'invalid_action_kind',
      'actionKind must be create_task, refine_task, decompose_task, create_session, create_exam, create_flashcard, create_subject, or create_chapter',
    );
  }
  const actionKind = obj.actionKind as ActionProposalKind;

  if (!obj.payload || typeof obj.payload !== 'object' || Array.isArray(obj.payload)) {
    throw new AccountProposalError('invalid_payload', 'payload must be a JSON object');
  }
  const clientRequestId = typeof obj.clientRequestId === 'string' ? obj.clientRequestId.trim() : '';
  if (!REQ_ID_RE.test(clientRequestId)) {
    throw new AccountProposalError(
      'invalid_client_request_id',
      'clientRequestId must be 8..128 ASCII characters ([A-Za-z0-9._:-])',
    );
  }

  const validator = PROPOSAL_ACTION_VALIDATORS[actionKind];
  const { payload: canonicalPayload, defaultSummary } = validator(obj.payload as Record<string, unknown>);

  const rawSummary = typeof obj.summary === 'string' && obj.summary.trim().length > 0 ? obj.summary.trim() : defaultSummary;
  const summary = [...rawSummary].slice(0, 240).join('');
  if (summary.length < 1 || hasNullOrBadControl(summary, false)) {
    throw new AccountProposalError('invalid_summary', 'Summary must be 1..240 valid characters');
  }

  return {
    actionKind,
    payload: canonicalPayload,
    payloadSha256: computeProposalPayloadSha256(canonicalPayload),
    summary,
    clientRequestId,
  };
}
