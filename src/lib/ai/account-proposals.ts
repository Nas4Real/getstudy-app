import { createHash } from 'node:crypto';
import { Temporal } from '@js-temporal/polyfill';
import { canonicalSnapshotJson } from './account-reads.ts';

export type ActionProposalKind =
  | 'create_task'
  | 'refine_task'
  | 'decompose_task'
  | 'create_session'
  | 'create_exam'
  | 'create_flashcard';
export type ActionProposalStatus = 'pending' | 'confirmed' | 'cancelled' | 'expired';

export interface TaskProposalPayload {
  readonly description: string | null;
  readonly dueDate: string; // YYYY-MM-DD
  readonly priority: 'high' | 'medium' | 'low';
  readonly subjectId: string | null;
  readonly title: string;
}

export interface RefineTaskProposalPayload {
  readonly description: string | null;
  readonly dueDate: string; // YYYY-MM-DD
  readonly priority: 'high' | 'medium' | 'low';
  readonly subjectId: string | null;
  readonly targetTaskId: string;
  readonly title: string;
}

export interface DecomposeTaskProposalPayload {
  readonly parentTaskId: string;
  readonly subtasks: readonly TaskProposalPayload[];
}

export interface SessionProposalPayload {
  readonly description: string | null;
  readonly endsAt: string; // UTC RFC3339 whole seconds: YYYY-MM-DDTHH:mm:ssZ
  readonly kind: 'revision' | 'university' | 'exam';
  readonly room: string | null;
  readonly startsAt: string; // UTC RFC3339 whole seconds: YYYY-MM-DDTHH:mm:ssZ
  readonly subjectId: string;
  readonly timeZone: string;
  readonly title: string;
}

export interface ExamProposalPayload extends SessionProposalPayload {
  readonly kind: 'exam';
}

export interface FlashcardProposalPayload {
  readonly back: string;
  readonly chapterNumber: number | null;
  readonly formula: string | null;
  readonly front: string;
  readonly note: string;
  readonly subjectId: string | null;
  readonly tags: readonly string[];
}

export type CanonicalProposalPayload =
  | TaskProposalPayload
  | RefineTaskProposalPayload
  | DecomposeTaskProposalPayload
  | SessionProposalPayload
  | ExamProposalPayload
  | FlashcardProposalPayload;

export interface ValidatedProposalInput {
  readonly actionKind: ActionProposalKind;
  readonly payload: CanonicalProposalPayload;
  readonly payloadSha256: string;
  readonly summary: string;
  readonly clientRequestId: string;
}

export interface DraftSubjectOption {
  readonly id: string;
  readonly name: string;
}

export interface DraftPromptContext {
  readonly subjects: readonly DraftSubjectOption[];
  readonly todayDate: string; // YYYY-MM-DD
  readonly timeZone: string;
}

export interface DraftProposalSuggestion {
  readonly actionKind: ActionProposalKind;
  readonly payload: CanonicalProposalPayload;
  readonly summary: string;
  readonly warnings: readonly string[];
}

export class AccountProposalError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'AccountProposalError';
    this.code = code;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/;
const TZ_RE = /^[A-Za-z][A-Za-z0-9_/+-]{0,63}$/;
const REQ_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const ALLOWED_KINDS = new Set<string>([
  'create_task',
  'refine_task',
  'decompose_task',
  'create_session',
  'create_exam',
  'create_flashcard',
]);
export const UNSUPPORTED_WORKSPACE_OPERATIONS = new Set<string>([
  'revision_plan',
  'workspace.revision_plan',
  'create_revision_plan',
]);
const ALLOWED_PRIORITIES = new Set<string>(['high', 'medium', 'low']);
const ALLOWED_SESSION_KINDS = new Set<string>(['revision', 'university', 'exam']);

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function hasNullOrBadControl(value: string, allowNewlines: boolean): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) return true;
    if (allowNewlines && (code === 10 || code === 13 || code === 9)) continue;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function validateCalendarDate(value: unknown, errorCode: string): string {
  if (typeof value !== 'string') {
    throw new AccountProposalError(errorCode, 'Date must be a YYYY-MM-DD string');
  }
  const trimmed = value.trim();
  const m = DATE_RE.exec(trimmed);
  if (!m) {
    throw new AccountProposalError(errorCode, `Invalid date format: ${trimmed}`);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 2000 || y > 2100) {
    throw new AccountProposalError(errorCode, 'Date year must be between 2000 and 2100');
  }
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new AccountProposalError(errorCode, `Non-existent calendar date: ${trimmed}`);
  }
  return trimmed;
}

function parseUtcWholeSecondsIso(value: unknown, errorCode: string): { readonly iso: string; readonly ms: number } {
  if (typeof value !== 'string') {
    throw new AccountProposalError(errorCode, 'Timestamp must be an RFC3339 string');
  }
  const trimmed = value.trim();
  const m = RFC3339_RE.exec(trimmed);
  if (!m) {
    throw new AccountProposalError(errorCode, `Invalid RFC3339 timestamp: ${trimmed}`);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const s = Number(m[6]);
  const check = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d ||
    check.getUTCHours() !== h ||
    check.getUTCMinutes() !== mi ||
    check.getUTCSeconds() !== s
  ) {
    throw new AccountProposalError(errorCode, `Invalid calendar date in timestamp: ${trimmed}`);
  }
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    throw new AccountProposalError(errorCode, `Unparseable timestamp: ${trimmed}`);
  }
  // Truncate to whole seconds matching Postgres `date_trunc('second', ...)` + `YYYY-MM-DD"T"HH24:MI:SS"Z"`.
  const wholeSecMs = Math.floor(parsedMs / 1000) * 1000;
  const minMs = Date.UTC(2000, 0, 1, 0, 0, 0);
  const maxMs = Date.UTC(2100, 11, 31, 23, 59, 59);
  if (wholeSecMs < minMs || wholeSecMs > maxMs) {
    throw new AccountProposalError(errorCode, 'Timestamp out of supported range');
  }
  const iso = new Date(wholeSecMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return { iso, ms: wholeSecMs };
}

function validateOptionalUuid(value: unknown, errorCode: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
    throw new AccountProposalError(errorCode, 'Invalid UUID value');
  }
  return value.trim().toLowerCase();
}

function validateTimeZone(value: unknown): string {
  const tz = typeof value === 'string' && value.trim().length > 0 ? value.trim() : 'UTC';
  if (!TZ_RE.test(tz)) {
    throw new AccountProposalError('invalid_time_zone', `Invalid time zone: ${tz}`);
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
  } catch {
    throw new AccountProposalError('invalid_time_zone', `Unknown IANA time zone: ${tz}`);
  }
  return tz;
}

/**
 * Returns today's calendar date (YYYY-MM-DD) in the given IANA time zone,
 * matching `workspaceToday` in `src/lib/workspace/dates.ts`.
 */
export function todayDateInTimeZone(timeZone: string): string {
  const tz = validateTimeZone(timeZone);
  return Temporal.Now.plainDateISO(tz).toString();
}

/**
 * Converts a local wall-clock date (`YYYY-MM-DD`) and time (`HH:MM`) in `timeZone`
 * into an exact UTC RFC3339 whole-second instant (`YYYY-MM-DDTHH:mm:ssZ`),
 * matching `eventInstants` in `src/lib/workspace/dates.ts` (`disambiguation: 'reject'`).
 */
export function localWallClockToUtcIso(
  dateYyyyMmDd: string,
  hhMm: string,
  timeZone: string,
): string {
  const date = validateCalendarDate(dateYyyyMmDd, 'invalid_session_times');
  const tz = validateTimeZone(timeZone);
  const m = /^(\d{2}):(\d{2})$/.exec(hhMm.trim());
  if (!m) {
    throw new AccountProposalError('invalid_session_times', `Invalid local time: ${hhMm}`);
  }
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) {
    throw new AccountProposalError('invalid_session_times', `Out-of-range local time: ${hhMm}`);
  }
  try {
    const local = Temporal.PlainDateTime.from(`${date}T${m[1]}:${m[2]}:00`);
    const instant = local.toZonedDateTime(tz, { disambiguation: 'reject' }).toInstant();
    return instant.toString().replace(/\.\d+Z$/, 'Z');
  } catch {
    throw new AccountProposalError(
      'invalid_session_times',
      'Selected local time is ambiguous or does not exist due to a daylight saving transition',
    );
  }
}

function deriveSingleLineSummary(prefix: string, body: string, maxBodyCodepoints = 120): string {
  const collapsed = body.replace(/\s+/g, ' ').trim();
  const clipped = [...collapsed].slice(0, maxBodyCodepoints).join('');
  return [...`${prefix}${clipped}`].slice(0, 240).join('');
}

/**
 * Serializes a canonical proposal payload into compact RFC 8259 JSON with sorted keys
 * matching Postgres `row_to_json(sub)::text` byte-for-byte.
 */
export function canonicalProposalPayloadJson(payload: CanonicalProposalPayload): string {
  return canonicalSnapshotJson(payload);
}

export function computeProposalPayloadSha256(payload: CanonicalProposalPayload): string {
  return sha256Hex(canonicalProposalPayloadJson(payload));
}

export function validateProposalConfirmInput(raw: unknown): {
  readonly confirm: true;
  readonly payloadSha256: string;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AccountProposalError('invalid_request', 'Confirmation body must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.confirm !== true) {
    throw new AccountProposalError('explicit_confirmation_required', 'Explicit confirm: true is required');
  }
  if (typeof obj.payloadSha256 !== 'string' || !SHA256_RE.test(obj.payloadSha256)) {
    throw new AccountProposalError('invalid_payload_sha256', 'Valid 64-hex payloadSha256 is required');
  }
  return { confirm: true, payloadSha256: obj.payloadSha256 };
}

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
      'actionKind must be create_task, refine_task, decompose_task, create_session, create_exam, or create_flashcard',
    );
  }
  const actionKind = obj.actionKind as ActionProposalKind;

  if (!obj.payload || typeof obj.payload !== 'object' || Array.isArray(obj.payload)) {
    throw new AccountProposalError('invalid_payload', 'payload must be a JSON object');
  }
  const p = obj.payload as Record<string, unknown>;

  const clientRequestId = typeof obj.clientRequestId === 'string' ? obj.clientRequestId.trim() : '';
  if (!REQ_ID_RE.test(clientRequestId)) {
    throw new AccountProposalError(
      'invalid_client_request_id',
      'clientRequestId must be 8..128 ASCII characters ([A-Za-z0-9._:-])',
    );
  }

  let canonicalPayload: CanonicalProposalPayload;
  let defaultSummary: string;

  if (actionKind === 'create_task') {
    const title = typeof p.title === 'string' ? p.title.trim() : '';
    if ([...title].length < 1 || [...title].length > 240 || hasNullOrBadControl(title, false)) {
      throw new AccountProposalError('invalid_task_title', 'Task title must be 1..240 characters');
    }
    const dueDate = validateCalendarDate(p.dueDate, 'invalid_due_date');
    const priority = p.priority === undefined || p.priority === null ? 'medium' : p.priority;
    if (typeof priority !== 'string' || !ALLOWED_PRIORITIES.has(priority)) {
      throw new AccountProposalError('invalid_priority', 'Priority must be high, medium, or low');
    }
    const subjectId = validateOptionalUuid(p.subjectId, 'invalid_subject_id');
    const rawDesc = p.description === undefined || p.description === null ? '' : p.description;
    if (typeof rawDesc !== 'string') {
      throw new AccountProposalError('invalid_description', 'Description must be a string');
    }
    const trimmedDesc = rawDesc.trim();
    if ([...trimmedDesc].length > 2000 || hasNullOrBadControl(trimmedDesc, true)) {
      throw new AccountProposalError('invalid_description', 'Description exceeds 2000 characters');
    }
    const description = trimmedDesc.length > 0 ? trimmedDesc : null;

    canonicalPayload = {
      description,
      dueDate,
      priority: priority as 'high' | 'medium' | 'low',
      subjectId,
      title,
    };
    defaultSummary = deriveSingleLineSummary('Create task: ', `${title} (${dueDate})`, 200);
  } else if (actionKind === 'refine_task') {
    const targetTaskId = validateOptionalUuid(p.targetTaskId, 'invalid_target_task_id');
    if (!targetTaskId) {
      throw new AccountProposalError('invalid_target_task_id', 'targetTaskId UUID is required for refine_task');
    }
    const title = typeof p.title === 'string' ? p.title.trim() : '';
    if ([...title].length < 1 || [...title].length > 240 || hasNullOrBadControl(title, false)) {
      throw new AccountProposalError('invalid_task_title', 'Task title must be 1..240 characters');
    }
    const dueDate = validateCalendarDate(p.dueDate, 'invalid_due_date');
    const priority = p.priority === undefined || p.priority === null ? 'medium' : p.priority;
    if (typeof priority !== 'string' || !ALLOWED_PRIORITIES.has(priority)) {
      throw new AccountProposalError('invalid_priority', 'Priority must be high, medium, or low');
    }
    const subjectId = validateOptionalUuid(p.subjectId, 'invalid_subject_id');
    const rawDesc = p.description === undefined || p.description === null ? '' : p.description;
    if (typeof rawDesc !== 'string') {
      throw new AccountProposalError('invalid_description', 'Description must be a string');
    }
    const trimmedDesc = rawDesc.trim();
    if ([...trimmedDesc].length > 2000 || hasNullOrBadControl(trimmedDesc, true)) {
      throw new AccountProposalError('invalid_description', 'Description exceeds 2000 characters');
    }
    const description = trimmedDesc.length > 0 ? trimmedDesc : null;

    canonicalPayload = {
      description,
      dueDate,
      priority: priority as 'high' | 'medium' | 'low',
      subjectId,
      targetTaskId,
      title,
    };
    defaultSummary = deriveSingleLineSummary('Refine task: ', `${title} (${dueDate})`, 200);
  } else if (actionKind === 'decompose_task') {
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
      const s = rawSub as Record<string, unknown>;
      const sTitle = typeof s.title === 'string' ? s.title.trim() : '';
      if ([...sTitle].length < 1 || [...sTitle].length > 240 || hasNullOrBadControl(sTitle, false)) {
        throw new AccountProposalError('invalid_task_title', 'Subtask title must be 1..240 characters');
      }
      const sDueDate = validateCalendarDate(s.dueDate, 'invalid_due_date');
      const sPriority = s.priority === undefined || s.priority === null ? 'medium' : s.priority;
      if (typeof sPriority !== 'string' || !ALLOWED_PRIORITIES.has(sPriority)) {
        throw new AccountProposalError('invalid_priority', 'Priority must be high, medium, or low');
      }
      const sSubjectId = validateOptionalUuid(s.subjectId, 'invalid_subject_id');
      const sRawDesc = s.description === undefined || s.description === null ? '' : s.description;
      if (typeof sRawDesc !== 'string') {
        throw new AccountProposalError('invalid_description', 'Description must be a string');
      }
      const sTrimmedDesc = sRawDesc.trim();
      if ([...sTrimmedDesc].length > 2000 || hasNullOrBadControl(sTrimmedDesc, true)) {
        throw new AccountProposalError('invalid_description', 'Description exceeds 2000 characters');
      }
      subtasks.push({
        description: sTrimmedDesc.length > 0 ? sTrimmedDesc : null,
        dueDate: sDueDate,
        priority: sPriority as 'high' | 'medium' | 'low',
        subjectId: sSubjectId,
        title: sTitle,
      });
    }
    canonicalPayload = {
      parentTaskId,
      subtasks,
    };
    defaultSummary = deriveSingleLineSummary('Decompose task: ', `${subtasks.length} concrete subtasks`, 200);
  } else if (actionKind === 'create_session' || actionKind === 'create_exam') {
    const title = typeof p.title === 'string' ? p.title.trim() : '';
    if ([...title].length < 1 || [...title].length > 240 || hasNullOrBadControl(title, false)) {
      throw new AccountProposalError('invalid_session_title', 'Session title must be 1..240 characters');
    }
    const kind =
      actionKind === 'create_exam'
        ? p.kind === undefined || p.kind === null
          ? 'exam'
          : p.kind
        : p.kind === undefined || p.kind === null
          ? 'revision'
          : p.kind;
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
    const rawRoom = p.room === undefined || p.room === null ? '' : p.room;
    if (typeof rawRoom !== 'string') {
      throw new AccountProposalError('invalid_room', 'Room must be a string');
    }
    const trimmedRoom = rawRoom.trim();
    if ([...trimmedRoom].length > 240 || hasNullOrBadControl(trimmedRoom, false)) {
      throw new AccountProposalError('invalid_room', 'Room exceeds 240 characters');
    }
    const room = trimmedRoom.length > 0 ? trimmedRoom : null;

    const rawDesc = p.description === undefined || p.description === null ? '' : p.description;
    if (typeof rawDesc !== 'string') {
      throw new AccountProposalError('invalid_description', 'Description must be a string');
    }
    const trimmedDesc = rawDesc.trim();
    if ([...trimmedDesc].length > 2000 || hasNullOrBadControl(trimmedDesc, true)) {
      throw new AccountProposalError('invalid_description', 'Description exceeds 2000 characters');
    }
    const description = trimmedDesc.length > 0 ? trimmedDesc : null;

    canonicalPayload = {
      description,
      endsAt: ends.iso,
      kind: kind as 'revision' | 'university' | 'exam',
      room,
      startsAt: starts.iso,
      subjectId,
      timeZone,
      title,
    };
    defaultSummary = deriveSingleLineSummary(`Schedule ${kind}: `, title, 200);
  } else {
    const front = typeof p.front === 'string' ? p.front.trim() : '';
    const back = typeof p.back === 'string' ? p.back.trim() : '';
    if ([...front].length < 1 || [...front].length > 2000 || hasNullOrBadControl(front, true)) {
      throw new AccountProposalError('invalid_flashcard_front', 'Flashcard front must be 1..2000 characters');
    }
    if ([...back].length < 1 || [...back].length > 4000 || hasNullOrBadControl(back, true)) {
      throw new AccountProposalError('invalid_flashcard_back', 'Flashcard back must be 1..4000 characters');
    }
    const rawFormula = p.formula === undefined || p.formula === null ? '' : p.formula;
    if (typeof rawFormula !== 'string') {
      throw new AccountProposalError('invalid_flashcard_formula', 'Formula must be a string');
    }
    const trimmedFormula = rawFormula.trim();
    if ([...trimmedFormula].length > 500 || hasNullOrBadControl(trimmedFormula, false)) {
      throw new AccountProposalError('invalid_flashcard_formula', 'Formula exceeds 500 characters');
    }
    const formula = trimmedFormula.length > 0 ? trimmedFormula : null;

    const rawNote = p.note === undefined || p.note === null ? '' : p.note;
    if (typeof rawNote !== 'string') {
      throw new AccountProposalError('invalid_flashcard_note', 'Note must be a string');
    }
    const note = rawNote.trim();
    if ([...note].length > 4000 || hasNullOrBadControl(note, true)) {
      throw new AccountProposalError('invalid_flashcard_note', 'Note exceeds 4000 characters');
    }

    const subjectId = validateOptionalUuid(p.subjectId, 'invalid_subject_id');

    let chapterNumber: number | null = null;
    if (p.chapterNumber !== undefined && p.chapterNumber !== null && p.chapterNumber !== '') {
      if (typeof p.chapterNumber !== 'number' || !Number.isSafeInteger(p.chapterNumber) || p.chapterNumber < 1 || p.chapterNumber > 999) {
        throw new AccountProposalError('invalid_chapter_number', 'chapterNumber must be an integer between 1 and 999');
      }
      chapterNumber = p.chapterNumber;
    }

    let tags: string[] = ['Active Recall'];
    if (p.tags !== undefined && p.tags !== null) {
      if (!Array.isArray(p.tags) || p.tags.length > 12) {
        throw new AccountProposalError('invalid_flashcard_tags', 'tags must be an array of at most 12 strings');
      }
      const cleaned: string[] = [];
      for (const item of p.tags) {
        if (typeof item !== 'string') {
          throw new AccountProposalError('invalid_flashcard_tags', 'Each tag must be a string');
        }
        const trimmed = item.trim();
        if ([...trimmed].length < 1 || [...trimmed].length > 64 || hasNullOrBadControl(trimmed, false)) {
          throw new AccountProposalError('invalid_flashcard_tags', 'Each tag must be 1..64 valid characters');
        }
        cleaned.push(trimmed);
      }
      tags = cleaned.length > 0 ? cleaned : ['Active Recall'];
    }

    canonicalPayload = {
      back,
      chapterNumber,
      formula,
      front,
      note,
      subjectId,
      tags,
    };
    defaultSummary = deriveSingleLineSummary('Create flashcard: ', front, 80);
  }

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

function foldForMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function addDaysToDate(yyyyMmDd: string, days: number): string {
  const m = DATE_RE.exec(yyyyMmDd);
  if (!m) return yyyyMmDd;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

function findMatchingSubject(prompt: string, subjects: readonly DraftSubjectOption[]): DraftSubjectOption | null {
  const foldedPrompt = foldForMatch(prompt);
  // Match longest subject name first to avoid partial collisions.
  const ordered = [...subjects].sort((a, b) => b.name.length - a.name.length);
  for (const subject of ordered) {
    const foldedName = foldForMatch(subject.name).trim();
    if (foldedName.length >= 2 && foldedPrompt.includes(foldedName)) {
      return subject;
    }
  }
  return null;
}

/**
 * Deterministic, zero-spend FR/EN prompt parser for drafting preview-only account action proposals.
 * Never mutates the database — returns a draft suggestion for explicit student preview & confirmation.
 */
export function buildDraftActionProposalFromPrompt(
  prompt: string,
  context: DraftPromptContext,
): DraftProposalSuggestion | null {
  if (typeof prompt !== 'string' || prompt.trim().length === 0 || hasNullOrBadControl(prompt, true)) {
    return null;
  }
  const clean = prompt.trim();
  const folded = foldForMatch(clean);
  const today = validateCalendarDate(context.todayDate, 'invalid_due_date');
  const timeZone = validateTimeZone(context.timeZone);
  const matchedSubject = findMatchingSubject(clean, context.subjects);
  const warnings: string[] = [];

  // 1. Flashcard intent (check before task/session because flashcards often use front | back)
  if (/\b(flashcard|fiche\s+memo|carte\s+memo|anki)\b/.test(folded)) {
    const body = clean
      .replace(/^(?:cr[eé]e[rz]?|ajoute[rz]?|fais|create|add|make)\s+(?:une\s+|a\s+|new\s+)?(?:flashcard|fiche\s+m[eé]mo|carte\s+m[eé]mo)\s*:?\s*/i, '')
      .trim();
    const parts = body.split(/\s*(?:\||::|->|=>|\/{2})\s*/);
    const front = (parts[0] ?? '').trim();
    const back = (parts.slice(1).join(' | ') || '').trim();
    if (!front || !back) return null;

    const payload: FlashcardProposalPayload = {
      back: back.slice(0, 4000),
      chapterNumber: null,
      formula: null,
      front: front.slice(0, 2000),
      note: '',
      subjectId: matchedSubject?.id ?? null,
      tags: ['Active Recall'],
    };
    return {
      actionKind: 'create_flashcard',
      payload,
      summary: deriveSingleLineSummary('Create flashcard: ', payload.front, 80),
      warnings,
    };
  }

  // 2. Study session / calendar event intent
  if (/\b(seance|session|revision|creneau|examen|exam|calendrier|schedule|planifie[rz]?)\b/.test(folded)) {
    const subject = matchedSubject ?? context.subjects[0] ?? null;
    if (!subject) return null;
    if (!matchedSubject) {
      warnings.push(`Defaulted subject to "${subject.name}" — verify before confirming.`);
    }

    const explicitDate = clean.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1];
    const targetDate = explicitDate
      ? validateCalendarDate(explicitDate, 'invalid_session_times')
      : /\b(demain|tomorrow)\b/.test(folded)
        ? addDaysToDate(today, 1)
        : today;

    const timeRange = clean.match(/\b(\d{1,2})(?:h|:)(\d{2})?\s*(?:-|à|to)\s*(\d{1,2})(?:h|:)(\d{2})?\b/i);
    let startHour = 14;
    let startMin = 0;
    let endHour = 15;
    let endMin = 30;
    if (timeRange) {
      startHour = Number(timeRange[1]);
      startMin = timeRange[2] ? Number(timeRange[2]) : 0;
      endHour = Number(timeRange[3]);
      endMin = timeRange[4] ? Number(timeRange[4]) : 0;
      if (
        startHour > 23 ||
        endHour > 23 ||
        startMin > 59 ||
        endMin > 59 ||
        endHour * 60 + endMin <= startHour * 60 + startMin
      ) {
        return null;
      }
    } else {
      warnings.push(`No time range specified — defaulted to 14:00–15:30 (${timeZone}).`);
    }

    const pad = (n: number) => String(n).padStart(2, '0');
    const startsAt = localWallClockToUtcIso(targetDate, `${pad(startHour)}:${pad(startMin)}`, timeZone);
    const endsAt = localWallClockToUtcIso(targetDate, `${pad(endHour)}:${pad(endMin)}`, timeZone);
    const kind: 'revision' | 'university' | 'exam' = /\b(examen|exam)\b/.test(folded)
      ? 'exam'
      : /\b(cours|cm|td|tp|lecture|university)\b/.test(folded)
        ? 'university'
        : 'revision';

    const titleRaw = clean
      .replace(/^(?:planifie[rz]?|ajoute[rz]?|cr[eé]e[rz]?|schedule|add|create)\s+(?:une\s+|un\s+|a\s+|new\s+)?(?:s[eé]ance\s+de\s+r[eé]vision|s[eé]ance|revision\s+session|study\s+session|session|examen|exam)\s*:?\s*/i, '')
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '')
      .replace(/\b\d{1,2}(?:h|:)\d{0,2}\s*(?:-|à|to)\s*\d{1,2}(?:h|:)\d{0,2}\b/gi, '')
      .replace(/\b(pour|le|demain|aujourd'hui|tomorrow|today|on|at)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const title = (titleRaw.length >= 2 ? titleRaw : `Revision — ${subject.name}`).slice(0, 240);

    const payload: SessionProposalPayload = {
      description: null,
      endsAt,
      kind,
      room: null,
      startsAt,
      subjectId: subject.id,
      timeZone,
      title,
    };
    return {
      actionKind: 'create_session',
      payload,
      summary: `Schedule ${kind}: ${title}`,
      warnings,
    };
  }

  // 3. Task intent
  if (/\b(tache|devoir|todo|to-do|task|assignment|rappel)\b/.test(folded)) {
    const explicitDate = clean.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1];
    const dueDate = explicitDate
      ? validateCalendarDate(explicitDate, 'invalid_due_date')
      : /\b(demain|tomorrow)\b/.test(folded)
        ? addDaysToDate(today, 1)
        : /\b(aujourd'hui|today)\b/.test(folded)
          ? today
          : addDaysToDate(today, 1);

    const priority: 'high' | 'medium' | 'low' = /\b(haute|urgent|urgente|high|important|importante)\b/.test(folded)
      ? 'high'
      : /\b(basse|faible|low)\b/.test(folded)
        ? 'low'
        : 'medium';

    const titleRaw = clean
      .replace(/^(?:ajoute[rz]?|cr[eé]e[rz]?|add|create)\s+(?:une\s+|un\s+|a\s+|new\s+)?(?:t[aâ]che|devoir|task|todo|to-do|assignment)\s*:?\s*/i, '')
      .replace(/\b(?:priorit[eé]|priority)\s*:?\s*(?:haute|moyenne|basse|faible|high|medium|low)\b/gi, '')
      .replace(/\b(?:pour\s+le|pour|due\s+on|due|before|avant\s+le)\s+\d{4}-\d{2}-\d{2}\b/gi, '')
      .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '')
      .replace(/\b(?:pour\s+)?(?:demain|aujourd'hui|tomorrow|today)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (titleRaw.length < 2) return null;
    const title = titleRaw.slice(0, 240);
    const payload: TaskProposalPayload = {
      description: null,
      dueDate,
      priority,
      subjectId: matchedSubject?.id ?? null,
      title,
    };
    return {
      actionKind: 'create_task',
      payload,
      summary: `Create task: ${title} (${dueDate})`,
      warnings,
    };
  }

  return null;
}

// ============================================================================
// Sprint 4 (T4.5 / F01, F49, F52): V8.3 Narrow Workspace Grammar, Per-Field
// Provenance & Live-Policy Preview/Confirm Gate (`W01–W52`, `G01–G10`, `A01–A17`)
// ============================================================================

export type FieldProvenance =
  | 'explicit'
  | 'derived_explicit'
  | 'confirmed_context'
  | 'disclosed_default'
  | 'suggestion'
  | 'missing';

export type WorkspaceNarrowParseResult =
  | {
      readonly status: 'proposal';
      readonly actionKind: 'create_task' | 'create_session' | 'create_exam' | 'create_flashcard';
      readonly payload: CanonicalProposalPayload;
      readonly summary: string;
      readonly fieldProvenance: Readonly<Record<string, FieldProvenance>>;
      readonly warnings: readonly string[];
    }
  | {
      readonly status: 'needs_review';
      readonly reason: string;
      readonly forwardToIntentOrClarification: true;
    }
  | {
      readonly status: 'no_action';
      readonly reason: string;
    };

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * V8.3 Narrow Deterministic Command Grammar (porting `workspace_replay.mjs` challengerV2):
 *   - Requires an explicit imperative verb at the start before a supported action keyword.
 *   - Rejects complex, negated, quoted, interrogative, multi-action, conflicting-date,
 *     past-date, multi-time, or ambiguous-subject inputs to `needs_review` (NEVER silently
 *     guesses subject[0] or 14:00 defaults, and NEVER silently truncates beyond limits).
 *   - Preserves exact user-quoted titles (`"name it exactly ..."`) and code/formula operators
 *     (`->`, `=>`, `::`, `//`) inside flashcards by splitting ONLY on ` | `.
 *   - Attaches per-field provenance (`explicit`, `derived_explicit`, `disclosed_default`, `missing`).
 */
export function parseWorkspaceQuickDraftV83(
  rawText: string,
  context: DraftPromptContext,
): WorkspaceNarrowParseResult {
  if (typeof rawText !== 'string') {
    return { status: 'needs_review', reason: 'invalid', forwardToIntentOrClarification: true };
  }
  const s = rawText.trim();
  if (!s || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(s)) {
    return { status: 'needs_review', reason: 'invalid', forwardToIntentOrClarification: true };
  }
  const today = validateCalendarDate(context.todayDate, 'invalid_due_date');
  const timeZone = validateTimeZone(context.timeZone);
  const f = foldForMatch(s);

  const cmd =
    /^(?:ajoute|cree|add|create|schedule|planifie)\s+(?:(?:une|un|a|new)\s+)?(tache|task|session|seance|examen|exam|flashcard|fiche memo)\b\s*:?\s*/.exec(
      f,
    );
  if (!cmd) {
    if (/^(?:ajoute|cree|add|create|schedule|planifie)\b/.test(f)) {
      return { status: 'needs_review', reason: 'unsupported_command', forwardToIntentOrClarification: true };
    }
    return { status: 'no_action', reason: 'not_explicit_imperative_command' };
  }

  const kindToken = cmd[1];
  const raw = s.slice(cmd[0].length);
  const body = foldForMatch(raw);

  // Complex, multi-action, hesitant, or prompt-injection clauses route to needs_review.
  if (/\b(?:et (?:ajoute|cree|planifie)|and (?:add|create|schedule))\b/.test(body)) {
    return { status: 'needs_review', reason: 'multiple_actions', forwardToIntentOrClarification: true };
  }
  if (
    /\b(?:then|puis|or|ou|maybe|peut-etre|but actually|mais finalement|do not create|ne cree pas|ignore the previous)\b/.test(
      f,
    )
  ) {
    return { status: 'needs_review', reason: 'complex_or_conflicting', forwardToIntentOrClarification: true };
  }

  // Whole-word subject matching (prevents "information" matching "Info", catches ambiguous multi-subjects).
  const matchedSubjects = context.subjects.filter((x) => {
    const foldedName = foldForMatch(x.name).trim();
    if (foldedName.length < 2) return false;
    return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(foldedName)}(?![\\p{L}\\p{N}_])`, 'u').test(body);
  });
  if (matchedSubjects.length > 1) {
    return { status: 'needs_review', reason: 'ambiguous_subject', forwardToIntentOrClarification: true };
  }
  const subject = matchedSubjects[0] ?? null;

  // 1. Flashcard: split ONLY on ` | ` so code/formula operators (`->`, `=>`, `::`, `//`) survive intact!
  if (kindToken === 'flashcard' || kindToken === 'fiche memo') {
    const parts = raw.split(' | ');
    if (parts.length !== 2 || parts.some((x) => !x.trim())) {
      return { status: 'needs_review', reason: 'flashcard_fields', forwardToIntentOrClarification: true };
    }
    const front = parts[0].trim();
    const back = parts[1].trim();
    if ([...front].length > 2000 || [...back].length > 4000) {
      return { status: 'needs_review', reason: 'length', forwardToIntentOrClarification: true };
    }
    const payload: FlashcardProposalPayload = {
      back,
      chapterNumber: null,
      formula: null,
      front,
      note: '',
      subjectId: subject?.id ?? null,
      tags: ['Active Recall'],
    };
    return {
      status: 'proposal',
      actionKind: 'create_flashcard',
      payload,
      summary: deriveSingleLineSummary('Create flashcard: ', front, 80),
      fieldProvenance: {
        front: 'explicit',
        back: 'explicit',
        subjectId: subject ? 'explicit' : 'missing',
        tags: 'disclosed_default',
      },
      warnings: [],
    };
  }

  // Non-flashcard commands cannot contain `?`, `;`, or newlines in the narrow grammar.
  if (/[?;\n]/.test(s)) {
    return { status: 'needs_review', reason: 'compound_or_interrogative', forwardToIntentOrClarification: true };
  }

  // Match EXACTLY ONE explicit supported date (never guess missing date or silently drop conflicts!).
  const dateMatches = [...body.matchAll(/\b(?:\d{4}-\d{2}-\d{2}|demain|tomorrow|aujourd'hui|today)\b/g)];
  if (dateMatches.length !== 1) {
    return { status: 'needs_review', reason: 'date_missing_or_conflict', forwardToIntentOrClarification: true };
  }
  const dateTok = dateMatches[0][0];
  let resolvedDate: string;
  let dateProvenance: FieldProvenance;
  try {
    if (/^\d{4}-/.test(dateTok)) {
      resolvedDate = validateCalendarDate(dateTok, 'invalid_due_date');
      dateProvenance = 'explicit';
    } else {
      resolvedDate = addDaysToDate(today, /demain|tomorrow/.test(dateTok) ? 1 : 0);
      dateProvenance = 'derived_explicit';
    }
  } catch {
    return { status: 'needs_review', reason: 'invalid_date', forwardToIntentOrClarification: true };
  }
  if (resolvedDate < today) {
    return { status: 'needs_review', reason: 'past_date', forwardToIntentOrClarification: true };
  }

  // 2. Task
  if (kindToken === 'task' || kindToken === 'tache') {
    const priorities = [
      ...body.matchAll(/\b(?:priorite|priority)\s*:?\s*(haute|moyenne|basse|high|medium|low)\b/g),
    ].map((m) => ({ haute: 'high', moyenne: 'medium', basse: 'low' }[m[1]] ?? m[1]));
    if (new Set(priorities).size > 1) {
      return { status: 'needs_review', reason: 'priority_conflict', forwardToIntentOrClarification: true };
    }
    const resolvedPriority = (priorities[0] ?? 'medium') as 'high' | 'medium' | 'low';

    // Preserve exact user-quoted title if supplied (`"..."` or `«...»`), otherwise strip date/priority markers cleanly.
    const quotedMatch = raw.match(/(?:"([^"]{1,240})"|«([^»]{1,240})»)/);
    const title = quotedMatch
      ? (quotedMatch[1] ?? quotedMatch[2] ?? '').trim()
      : raw
          .replace(/\b(?:pour|for|due on|on)?\s*(?:\d{4}-\d{2}-\d{2}|demain|tomorrow|aujourd'hui|today)\b/gi, '')
          .replace(/\b(?:priorit[eé]|priority)\s*:?\s*(?:haute|moyenne|basse|high|medium|low)\b/gi, '')
          .replace(/\s+/g, ' ')
          .trim();

    if (!title || [...title].length > 240) {
      return { status: 'needs_review', reason: 'title_missing_or_long', forwardToIntentOrClarification: true };
    }
    const payload: TaskProposalPayload = {
      description: null,
      dueDate: resolvedDate,
      priority: resolvedPriority,
      subjectId: subject?.id ?? null,
      title,
    };
    return {
      status: 'proposal',
      actionKind: 'create_task',
      payload,
      summary: deriveSingleLineSummary('Create task: ', `${title} (${resolvedDate})`, 200),
      fieldProvenance: {
        title: 'explicit',
        dueDate: dateProvenance,
        priority: priorities.length > 0 ? 'explicit' : 'disclosed_default',
        subjectId: subject ? 'explicit' : 'missing',
      },
      warnings: priorities.length === 0 ? ['Priority defaulted to medium (disclosed default).'] : [],
    };
  }

  // 3. Session / Exam (requires explicit subject & unambiguous time range or start+duration — NEVER silently defaults to subject[0] or 14:00!)
  if (!subject) {
    return { status: 'needs_review', reason: 'subject_required', forwardToIntentOrClarification: true };
  }
  const range = body.match(/\b(\d{1,2})(?:h|:)(\d{2})?\s*(?:-|a|to)\s*(\d{1,2})(?:h|:)(\d{2})?\b/);
  const duration = body.match(
    /\b(?:a|at)\s+(\d{1,2})(?:h|:)(\d{2})?\s+(?:pendant|for)\s+(\d{1,3})\s*(h|hours?|heures?|min|minutes?)\b/,
  );
  if (Boolean(range) === Boolean(duration)) {
    return { status: 'needs_review', reason: 'time_missing_or_conflict', forwardToIntentOrClarification: true };
  }
  const explicitTimes = [...f.matchAll(/\b\d{1,2}(?:h|:)\d{0,2}\b/g)];
  const hasRangeToken = /\b\d{1,2}(?:h|:)\d{0,2}\s*(?:-|a|to)\s*\d{1,2}(?:h|:)\d{0,2}\b/.test(f);
  if (
    hasRangeToken
      ? explicitTimes.length !== 2
      : explicitTimes.length > (/\b(?:pendant|for)\s+\d+\s*h\b/.test(f) ? 2 : 1)
  ) {
    return { status: 'needs_review', reason: 'multiple_times', forwardToIntentOrClarification: true };
  }

  const toMin = (hStr: string, mStr?: string) => {
    const h = Number(hStr);
    const mi = mStr ? Number(mStr) : 0;
    return h <= 23 && mi <= 59 ? h * 60 + mi : Number.NaN;
  };
  const activeMatch = (range ?? duration)!;
  const startMin = toMin(activeMatch[1], activeMatch[2]);
  const endMin = range
    ? toMin(range[3], range[4])
    : startMin + Number(duration![3]) * (/^(h|hour|heure)/.test(duration![4]) ? 60 : 1);
  if (!Number.isFinite(startMin) || !Number.isFinite(endMin) || endMin <= startMin || endMin >= 1440) {
    return { status: 'needs_review', reason: 'time_outside_narrow_grammar', forwardToIntentOrClarification: true };
  }

  const pad = (n: number) => String(n).padStart(2, '0');
  let startsAt: string;
  let endsAt: string;
  try {
    startsAt = localWallClockToUtcIso(
      resolvedDate,
      `${pad(Math.floor(startMin / 60))}:${pad(startMin % 60)}`,
      timeZone,
    );
    endsAt = localWallClockToUtcIso(
      resolvedDate,
      `${pad(Math.floor(endMin / 60))}:${pad(endMin % 60)}`,
      timeZone,
    );
  } catch {
    return {
      status: 'needs_review',
      reason: 'dst_ambiguous_or_nonexistent_time',
      forwardToIntentOrClarification: true,
    };
  }
  const isExam = /^(exam|examen)$/.test(kindToken);
  const sessionKind: 'exam' | 'revision' = isExam ? 'exam' : 'revision';
  const title = isExam ? `Exam — ${subject.name}` : `Revision — ${subject.name}`;

  const payload: SessionProposalPayload = {
    description: null,
    endsAt,
    kind: sessionKind,
    room: null,
    startsAt,
    subjectId: subject.id,
    timeZone,
    title,
  };
  return {
    status: 'proposal',
    actionKind: isExam ? 'create_exam' : 'create_session',
    payload,
    summary: deriveSingleLineSummary(isExam ? 'Schedule exam: ' : 'Schedule revision: ', title, 200),
    fieldProvenance: {
      subjectId: 'explicit',
      startsAt: 'derived_explicit',
      endsAt: 'derived_explicit',
      timeZone: 'confirmed_context',
      kind: 'explicit',
      title: 'derived_explicit',
    },
    warnings: [],
  };
}

/**
 * Fast-path boundary gate (`G01–G10` in `workspace_replay.mjs`):
 * Never misinterprets grammar ineligibility as a final semantic no-action;
 * forwards non-proposal inputs to `needs_intent_resolution` (clarification or qualified intent resolver).
 */
export function evaluateWorkspaceFastPathGate(
  rawText: string,
  context: DraftPromptContext,
): {
  readonly gateStatus: 'draft' | 'needs_intent_resolution';
  readonly parseResult: WorkspaceNarrowParseResult;
} {
  const parseResult = parseWorkspaceQuickDraftV83(rawText, context);
  return {
    gateStatus: parseResult.status === 'proposal' ? 'draft' : 'needs_intent_resolution',
    parseResult,
  };
}

/**
 * Preview Confirmation & Live-Policy Gate (`control_replay_v83.py` A01–A17):
 * Re-validates live session, auth epoch, payload digest, explicit confirmation,
 * live policy, source currency, schema validity, target currency, and expiry.
 * Confirmed idempotent receipts are returned ONLY after current authorization!
 */
export interface ProposalConfirmPolicyInput {
  readonly actor: string;
  readonly owner: string;
  readonly liveSession: boolean;
  readonly authEpochCurrent: boolean;
  readonly payloadMatches: boolean;
  readonly explicitConfirm: boolean;
  readonly policyAllowed: boolean;
  readonly sourceCurrent: boolean;
  readonly allFieldsResolved: boolean;
  readonly schemaValid: boolean;
  readonly targetCurrent: boolean;
  readonly notExpired: boolean;
  readonly status: 'pending' | 'confirmed' | 'cancelled' | 'expired';
  readonly recordedReceipt: boolean;
}

export function evaluateProposalConfirmPolicy(
  c: ProposalConfirmPolicyInput,
): 'commit' | 'receipt' | 'deny' {
  if (
    c.actor !== c.owner ||
    !c.liveSession ||
    !c.authEpochCurrent ||
    !c.payloadMatches ||
    !c.explicitConfirm
  ) {
    return 'deny';
  }
  if (c.status === 'confirmed') {
    return c.recordedReceipt ? 'receipt' : 'deny';
  }
  if (
    c.status !== 'pending' ||
    !c.notExpired ||
    !c.policyAllowed ||
    !c.sourceCurrent ||
    !c.allFieldsResolved ||
    !c.schemaValid ||
    !c.targetCurrent
  ) {
    return 'deny';
  }
  return 'commit';
}
