import { createHash } from 'node:crypto';
import { Temporal } from '@js-temporal/polyfill';
import { canonicalSnapshotJson } from '../account-reads.ts';

export type ActionProposalKind =
  | 'create_task'
  | 'refine_task'
  | 'decompose_task'
  | 'create_session'
  | 'create_exam'
  | 'create_flashcard'
  | 'create_subject'
  | 'create_chapter';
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

export interface SubjectProposalPayload {
  readonly coefficient: number;
  readonly color: string;
  readonly name: string;
  readonly professor: string | null;
}

export interface ChapterProposalPayload {
  readonly description: string | null;
  readonly difficulty: 'easy' | 'medium' | 'hard' | null;
  readonly level: 'not_started' | 'beginner' | 'intermediate' | 'mastered';
  readonly number: number | null;
  readonly subjectId: string;
  readonly title: string;
}

export type CanonicalProposalPayload =
  | TaskProposalPayload
  | RefineTaskProposalPayload
  | DecomposeTaskProposalPayload
  | SessionProposalPayload
  | ExamProposalPayload
  | FlashcardProposalPayload
  | SubjectProposalPayload
  | ChapterProposalPayload;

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

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
export const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/;
export const TZ_RE = /^[A-Za-z][A-Za-z0-9_/+-]{0,63}$/;
export const REQ_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;

export const ALLOWED_KINDS = new Set<string>([
  'create_task',
  'refine_task',
  'decompose_task',
  'create_session',
  'create_exam',
  'create_flashcard',
  'create_subject',
  'create_chapter',
]);
export const UNSUPPORTED_WORKSPACE_OPERATIONS = new Set<string>([
  'revision_plan',
  'workspace.revision_plan',
  'create_revision_plan',
]);
export const ALLOWED_PRIORITIES = new Set<string>(['high', 'medium', 'low']);
export const ALLOWED_SESSION_KINDS = new Set<string>(['revision', 'university', 'exam']);
export const ALLOWED_CHAPTER_LEVELS = new Set<string>(['not_started', 'beginner', 'intermediate', 'mastered']);
export const ALLOWED_CHAPTER_DIFFICULTIES = new Set<string>(['easy', 'medium', 'hard']);
export const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function hasNullOrBadControl(value: string, allowNewlines: boolean): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) return true;
    if (allowNewlines && (code === 10 || code === 13 || code === 9)) continue;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function validateCalendarDate(value: unknown, errorCode: string): string {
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

export function parseUtcWholeSecondsIso(value: unknown, errorCode: string): { readonly iso: string; readonly ms: number } {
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

export function validateOptionalUuid(value: unknown, errorCode: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
    throw new AccountProposalError(errorCode, 'Invalid UUID value');
  }
  return value.trim().toLowerCase();
}

export function validateTimeZone(value: unknown): string {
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
export function todayDateInTimeZone(timeZone: string, now?: Date): string {
  const tz = validateTimeZone(timeZone);
  if (now instanceof Date && Number.isFinite(now.getTime())) {
    return Temporal.Instant.fromEpochMilliseconds(now.getTime())
      .toZonedDateTimeISO(tz)
      .toPlainDate()
      .toString();
  }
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

export function deriveSingleLineSummary(prefix: string, body: string, maxBodyCodepoints = 120): string {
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

