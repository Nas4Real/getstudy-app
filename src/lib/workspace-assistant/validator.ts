import { randomUUID } from 'node:crypto';
import { Temporal } from '@js-temporal/polyfill';
import { localWallClockToUtcIso } from '../ai/account-proposals.ts';
import type { DocumentCategory } from '../workspace/documents.ts';
import type {
  ValidatedWorkspaceAssistantTurn,
  WorkspaceActionKind,
  WorkspaceActionProposal,
  WorkspaceLiveSnapshot,
  WorkspaceSnapshotDisplayKind,
} from './types.ts';

export const WORKSPACE_ASSISTANT_SCHEMA_NAME = 'getstudy_workspace_assistant_v2';
export const MAX_ACTIONS_PER_TURN = 40;
export const MAX_REPEAT_WEEKS = 16;
export const MAX_EXPANDED_OCCURRENCES_PER_BATCH = 160;

const ALLOWED_ACTION_KINDS: readonly WorkspaceActionKind[] = [
  'create_subject',
  'create_chapter',
  'update_chapter',
  'delete_chapter',
  'create_task',
  'update_task',
  'complete_task',
  'delete_task',
  'create_session',
  'create_exam',
  'update_event',
  'delete_event',
  'create_folder',
  'save_staged_document',
  'move_document',
];

const ACTION_KIND_SET = new Set<string>(ALLOWED_ACTION_KINDS);
const ALLOWED_PRIORITIES = new Set<string>(['high', 'medium', 'low']);
const ALLOWED_SESSION_KINDS = new Set<string>(['university', 'revision', 'exam']);
const ALLOWED_DIFFICULTIES = new Set<string>(['easy', 'medium', 'hard']);
const ALLOWED_LEVELS = new Set<string>(['not_started', 'beginner', 'intermediate', 'mastered']);
const ALLOWED_CATEGORIES = new Set<string>(['course_notes', 'problem_set', 'past_exam', 'summary', 'schedule']);
const ALLOWED_SNAPSHOT_KINDS = new Set<string>(['schedule', 'tasks', 'documents', 'subjects']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const REF_ID_RE = /^[a-zA-Z0-9_-]{2,48}$/;
const INVALID_FOLDER_CHARS_RE = /[\/\\\u0000-\u001f\u007f]/u;

const SUBJECT_PALETTE = [
  '#38bdf8',
  '#a855f7',
  '#22c55e',
  '#f59e0b',
  '#ec4899',
  '#14b8a6',
  '#f97316',
  '#6366f1',
] as const;

export const WORKSPACE_ASSISTANT_STRICT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['reply', 'snapshotKind', 'actions'],
  properties: {
    reply: { type: 'string' },
    snapshotKind: {
      type: ['string', 'null'],
      enum: ['schedule', 'tasks', 'documents', 'subjects', null],
    },
    actions: {
      type: 'array',
      maxItems: MAX_ACTIONS_PER_TURN,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'kind',
          'refId',
          'name',
          'code',
          'professor',
          'coefficient',
          'color',
          'title',
          'description',
          'dueDate',
          'priority',
          'completed',
          'subtasks',
          'sessionKind',
          'date',
          'startTime',
          'endTime',
          'repeatWeeks',
          'room',
          'allowedMaterial',
          'attended',
          'chapterNumber',
          'difficulty',
          'estimatedHours',
          'level',
          'category',
          'fileName',
          'subjectId',
          'subjectRef',
          'folderId',
          'folderRef',
          'moveToRoot',
          'parentFolderId',
          'parentFolderRef',
          'targetId',
        ],
        properties: {
          kind: { type: 'string', enum: [...ALLOWED_ACTION_KINDS] },
          refId: { type: ['string', 'null'] },
          name: { type: ['string', 'null'] },
          code: { type: ['string', 'null'] },
          professor: { type: ['string', 'null'] },
          coefficient: { type: ['number', 'null'] },
          color: { type: ['string', 'null'] },
          title: { type: ['string', 'null'] },
          description: { type: ['string', 'null'] },
          dueDate: { type: ['string', 'null'] },
          priority: { type: ['string', 'null'], enum: ['high', 'medium', 'low', null] },
          completed: { type: ['boolean', 'null'] },
          subtasks: {
            type: ['array', 'null'],
            items: { type: 'string' },
          },
          sessionKind: { type: ['string', 'null'], enum: ['university', 'revision', 'exam', null] },
          date: { type: ['string', 'null'] },
          startTime: { type: ['string', 'null'] },
          endTime: { type: ['string', 'null'] },
          repeatWeeks: { type: ['integer', 'null'] },
          room: { type: ['string', 'null'] },
          allowedMaterial: { type: ['string', 'null'] },
          attended: { type: ['boolean', 'null'] },
          chapterNumber: { type: ['integer', 'null'] },
          difficulty: { type: ['string', 'null'], enum: ['easy', 'medium', 'hard', null] },
          estimatedHours: { type: ['number', 'null'] },
          level: {
            type: ['string', 'null'],
            enum: ['not_started', 'beginner', 'intermediate', 'mastered', null],
          },
          category: {
            type: ['string', 'null'],
            enum: ['course_notes', 'problem_set', 'past_exam', 'summary', 'schedule', null],
          },
          fileName: { type: ['string', 'null'] },
          subjectId: { type: ['string', 'null'] },
          subjectRef: { type: ['string', 'null'] },
          folderId: { type: ['string', 'null'] },
          folderRef: { type: ['string', 'null'] },
          moveToRoot: { type: ['boolean', 'null'] },
          parentFolderId: { type: ['string', 'null'] },
          parentFolderRef: { type: ['string', 'null'] },
          targetId: { type: ['string', 'null'] },
        },
      },
    },
  },
} as const;

export interface StagedFileValidationInfo {
  readonly fileId?: string;
  readonly fileName: string;
  readonly libraryCompatible: boolean;
  readonly duplicateDocumentId: string | null;
}

export interface ValidateTurnOptions {
  readonly snapshot: WorkspaceLiveSnapshot;
  readonly stagedFile?: StagedFileValidationInfo | null;
  readonly stagedFiles?: readonly StagedFileValidationInfo[];
}

function normalizeMatchKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('```') || !trimmed.endsWith('```') || trimmed.length < 7) {
    return trimmed;
  }
  const firstNl = trimmed.indexOf('\n');
  const lastNl = trimmed.lastIndexOf('\n');
  if (firstNl === -1 || lastNl <= firstNl) return trimmed;
  const header = trimmed.slice(3, firstNl).replace(/\r$/, '').trim().toLowerCase();
  if (header !== '' && header !== 'json') return trimmed;
  return trimmed.slice(firstNl + 1, lastNl).replace(/\r$/, '').trim();
}

function cleanText(value: unknown, maxLen: number, allowNewlines = false): string | null {
  if (typeof value !== 'string') return null;
  const stripped = value.replace(/\u0000/g, '').trim();
  if (!stripped) return null;
  const normalized = allowNewlines
    ? stripped.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    : stripped.replace(/\s+/g, ' ');
  return normalized.slice(0, maxLen);
}

function cleanFolderName(value: unknown): string | null {
  const name = cleanText(value, 120);
  if (!name) return null;
  if (name === '.' || name === '..' || INVALID_FOLDER_CHARS_RE.test(name)) return null;
  return name;
}

function cleanPositiveNum(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < min || value > max) return null;
  return Math.round(value * 100) / 100;
}

function cleanRef(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return REF_ID_RE.test(trimmed) ? trimmed : null;
}

function cleanDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!DATE_RE.test(trimmed)) return null;
  const [y, m, d] = trimmed.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    return null;
  }
  return trimmed;
}

interface ResolvedTimeSlot {
  readonly startsAt: string;
  readonly endsAt: string;
  readonly date: string;
  readonly startTime: string;
  readonly endTime: string;
}

function resolveWallClockRange(
  dateVal: unknown,
  startVal: unknown,
  endVal: unknown,
  timeZone: string,
): ResolvedTimeSlot | null {
  const date = cleanDate(dateVal);
  const startTime = typeof startVal === 'string' && TIME_RE.test(startVal.trim()) ? startVal.trim() : null;
  const endTime = typeof endVal === 'string' && TIME_RE.test(endVal.trim()) ? endVal.trim() : null;
  if (!date || !startTime || !endTime) return null;
  try {
    const startsAt = localWallClockToUtcIso(date, startTime, timeZone);
    const endsAt = localWallClockToUtcIso(date, endTime, timeZone);
    const diffMs = Date.parse(endsAt) - Date.parse(startsAt);
    if (!Number.isFinite(diffMs) || diffMs < 60_000 || diffMs > 24 * 60 * 60 * 1000) {
      return null;
    }
    return { startsAt, endsAt, date, startTime, endTime };
  } catch {
    return null;
  }
}

function expandWeeklyOccurrences(
  base: ResolvedTimeSlot,
  repeatWeeks: number,
  timeZone: string,
): { readonly slots: ResolvedTimeSlot[]; readonly skippedDstDates: readonly string[] } {
  const slots: ResolvedTimeSlot[] = [base];
  const skippedDstDates: string[] = [];
  if (repeatWeeks <= 1) return { slots, skippedDstDates };
  const startPlain = Temporal.PlainDate.from(base.date);
  for (let w = 1; w < repeatWeeks; w += 1) {
    const nextDate = startPlain.add({ days: 7 * w }).toString();
    const resolved = resolveWallClockRange(nextDate, base.startTime, base.endTime, timeZone);
    if (resolved) slots.push(resolved);
    else skippedDstDates.push(nextDate);
  }
  return { slots, skippedDstDates };
}

export function validateAndNormalizeAssistantTurn(
  rawModelOutput: string,
  options: ValidateTurnOptions,
): ValidatedWorkspaceAssistantTurn {
  const stripped = stripJsonFences(rawModelOutput);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    throw new Error('invalid_model_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid_model_envelope');
  }
  const obj = parsed as Record<string, unknown>;
  const reply = cleanText(obj.reply, 6000, true);
  if (!reply) {
    throw new Error('empty_assistant_reply');
  }

  const snapshotKind: WorkspaceSnapshotDisplayKind =
    typeof obj.snapshotKind === 'string' && ALLOWED_SNAPSHOT_KINDS.has(obj.snapshotKind)
      ? (obj.snapshotKind as WorkspaceSnapshotDisplayKind)
      : null;

  const rawActions = Array.isArray(obj.actions) ? obj.actions.slice(0, MAX_ACTIONS_PER_TURN) : [];
  const warnings: string[] = [];

  const { snapshot } = options;
  const stagedFiles: readonly StagedFileValidationInfo[] =
    options.stagedFiles && options.stagedFiles.length > 0
      ? options.stagedFiles
      : options.stagedFile
        ? [options.stagedFile]
        : [];

  const subjectById = new Map(snapshot.subjects.map((s) => [s.id, s]));
  const existingSubjectByNormName = new Map(snapshot.subjects.map((s) => [normalizeMatchKey(s.name), s]));
  const folderById = new Map(snapshot.folders.filter((f) => f.id !== null).map((f) => [f.id!, f]));
  const existingFolderByParentAndName = new Map(
    snapshot.folders
      .filter((f) => f.id !== null)
      .map((f) => [`${f.parentId ?? 'ROOT'}::${normalizeMatchKey(f.name)}`, f]),
  );
  const taskById = new Map(snapshot.tasks.map((t) => [t.id, t]));
  const eventById = new Map(snapshot.events.map((e) => [e.id, e]));
  const chapterById = new Map(snapshot.chapters.map((c) => [c.id, c]));
  const docById = new Map(snapshot.documents.map((d) => [d.id, d]));

  // First pass: collect valid refIds declared by create_subject / create_folder,
  // resolving nested folder chains via fixed-point iteration so existing nested folders
  // alias cleanly before Pass 2 runs (zero dangling folderRefs!).
  const declaredSubjectRefs = new Map<string, string>(); // refId -> new subject name
  const aliasedSubjectRefs = new Map<string, { readonly id: string; readonly name: string }>();
  const declaredFolderRefs = new Map<
    string,
    { readonly name: string; readonly parentFolderId: string | null; readonly parentFolderRef: string | null }
  >();
  const aliasedFolderRefs = new Map<string, { readonly id: string; readonly path: string }>();
  const pendingFolders: {
    readonly refId: string;
    readonly name: string;
    readonly parentFolderId: string | null;
    readonly parentFolderRef: string | null;
  }[] = [];

  for (const raw of rawActions) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const a = raw as Record<string, unknown>;
    const refId = cleanRef(a.refId);
    if (!refId) continue;
    if (a.kind === 'create_subject') {
      const name = cleanText(a.name, 120) ?? cleanText(a.title, 120);
      if (!name) continue;
      const existing = existingSubjectByNormName.get(normalizeMatchKey(name));
      if (existing) {
        aliasedSubjectRefs.set(refId, { id: existing.id, name: existing.name });
      } else {
        declaredSubjectRefs.set(refId, name);
      }
    } else if (a.kind === 'create_folder') {
      const name = cleanFolderName(a.name) ?? cleanFolderName(a.title);
      if (!name) continue;
      const parentFolderId =
        typeof a.parentFolderId === 'string' && folderById.has(a.parentFolderId) ? a.parentFolderId : null;
      const rawParentRef = cleanRef(a.parentFolderRef);
      const parentFolderRef = !parentFolderId && rawParentRef && rawParentRef !== refId ? rawParentRef : null;
      pendingFolders.push({ refId, name, parentFolderId, parentFolderRef });
    }
  }

  const allPendingFolderRefIds = new Set(pendingFolders.map((f) => f.refId));
  // Fixed-point pass (up to depth 8) to alias existing nested folders bottom-up from parents
  for (let pass = 0; pass < 8; pass += 1) {
    let changed = false;
    for (const f of pendingFolders) {
      if (aliasedFolderRefs.has(f.refId) || declaredFolderRefs.has(f.refId)) continue;
      const validParentRef =
        f.parentFolderRef && allPendingFolderRefIds.has(f.parentFolderRef) ? f.parentFolderRef : null;
      const resolvedParentId =
        f.parentFolderId ?? (validParentRef ? aliasedFolderRefs.get(validParentRef)?.id ?? null : null);
      const waitingOnParent =
        validParentRef !== null &&
        !aliasedFolderRefs.has(validParentRef) &&
        !declaredFolderRefs.has(validParentRef);
      if (waitingOnParent) continue;

      if (!validParentRef || aliasedFolderRefs.has(validParentRef)) {
        const existing = existingFolderByParentAndName.get(
          `${resolvedParentId ?? 'ROOT'}::${normalizeMatchKey(f.name)}`,
        );
        if (existing && existing.id) {
          aliasedFolderRefs.set(f.refId, { id: existing.id, path: existing.path });
          changed = true;
          continue;
        }
      }
      declaredFolderRefs.set(f.refId, {
        name: f.name,
        parentFolderId: resolvedParentId,
        parentFolderRef: validParentRef && declaredFolderRefs.has(validParentRef) ? validParentRef : null,
      });
      changed = true;
    }
    if (!changed) break;
  }
  // Any cyclic/unresolved folder refs left in pendingFolders are treated as root new folders (or existing root alias)
  for (const f of pendingFolders) {
    if (aliasedFolderRefs.has(f.refId) || declaredFolderRefs.has(f.refId)) continue;
    const existing = existingFolderByParentAndName.get(`ROOT::${normalizeMatchKey(f.name)}`);
    if (existing && existing.id) {
      aliasedFolderRefs.set(f.refId, { id: existing.id, path: existing.path });
    } else {
      declaredFolderRefs.set(f.refId, { name: f.name, parentFolderId: null, parentFolderRef: null });
    }
  }

  const resolveDeclaredFolderPath = (refId: string, depth = 0): string => {
    if (depth > 8) return 'Documents';
    const aliased = aliasedFolderRefs.get(refId);
    if (aliased) return aliased.path;
    const info = declaredFolderRefs.get(refId);
    if (!info) return 'Documents';
    if (info.parentFolderId) {
      const parent = folderById.get(info.parentFolderId);
      return parent ? `${parent.path} / ${info.name}` : `Documents / ${info.name}`;
    }
    if (info.parentFolderRef && info.parentFolderRef !== refId) {
      if (aliasedFolderRefs.has(info.parentFolderRef)) {
        return `${aliasedFolderRefs.get(info.parentFolderRef)!.path} / ${info.name}`;
      }
      if (declaredFolderRefs.has(info.parentFolderRef)) {
        return `${resolveDeclaredFolderPath(info.parentFolderRef, depth + 1)} / ${info.name}`;
      }
    }
    return `Documents / ${info.name}`;
  };

  const resolveSubjectBinding = (
    a: Record<string, unknown>,
  ): {
    readonly subjectId: string | null;
    readonly subjectRef: string | null;
    readonly subjectName: string | null;
  } => {
    if (typeof a.subjectId === 'string' && subjectById.has(a.subjectId)) {
      const s = subjectById.get(a.subjectId)!;
      return { subjectId: s.id, subjectRef: null, subjectName: s.name };
    }
    const ref = cleanRef(a.subjectRef);
    if (ref) {
      const aliased = aliasedSubjectRefs.get(ref);
      if (aliased) {
        return { subjectId: aliased.id, subjectRef: null, subjectName: aliased.name };
      }
      if (declaredSubjectRefs.has(ref)) {
        return { subjectId: null, subjectRef: ref, subjectName: declaredSubjectRefs.get(ref)! };
      }
    }
    return { subjectId: null, subjectRef: null, subjectName: null };
  };

  const resolveFolderBinding = (
    a: Record<string, unknown>,
  ): {
    readonly folderId: string | null;
    readonly folderRef: string | null;
    readonly folderPath: string;
    readonly explicitInvalid: boolean;
  } => {
    if (typeof a.folderId === 'string' && a.folderId.trim().length > 0) {
      const trimmed = a.folderId.trim();
      if (folderById.has(trimmed)) {
        const f = folderById.get(trimmed)!;
        return { folderId: f.id, folderRef: null, folderPath: f.path, explicitInvalid: false };
      }
      return { folderId: null, folderRef: null, folderPath: 'Documents', explicitInvalid: true };
    }
    if (typeof a.folderRef === 'string' && a.folderRef.trim().length > 0) {
      const ref = cleanRef(a.folderRef);
      if (ref) {
        const aliased = aliasedFolderRefs.get(ref);
        if (aliased) {
          return { folderId: aliased.id, folderRef: null, folderPath: aliased.path, explicitInvalid: false };
        }
        if (declaredFolderRefs.has(ref)) {
          return { folderId: null, folderRef: ref, folderPath: resolveDeclaredFolderPath(ref), explicitInvalid: false };
        }
      }
      return { folderId: null, folderRef: null, folderPath: 'Documents', explicitInvalid: true };
    }
    return { folderId: null, folderRef: null, folderPath: 'Documents', explicitInvalid: false };
  };

  // Track existing + newly scheduled time intervals for duplicate & overlap detection
  interface ScheduledInterval {
    readonly title: string;
    readonly subjectKey: string;
    readonly startMs: number;
    readonly endMs: number;
    readonly localClock: string;
    readonly isExisting: boolean;
  }

  const intervals: ScheduledInterval[] = snapshot.events
    .map((e) => ({
      title: e.title,
      subjectKey: e.subjectId,
      startMs: Date.parse(e.startsAt),
      endMs: Date.parse(e.endsAt),
      localClock:
        e.localStartTime && e.localEndTime ? `${e.localStartTime}–${e.localEndTime}` : e.startsAt.slice(11, 16),
      isExisting: true,
    }))
    .filter((iv) => Number.isFinite(iv.startMs) && Number.isFinite(iv.endMs));

  const actions: WorkspaceActionProposal[] = [];
  let paletteIdx = snapshot.subjects.length;
  let totalExpandedOccurrences = 0;

  for (const raw of rawActions) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const a = raw as Record<string, unknown>;
    if (typeof a.kind !== 'string' || !ACTION_KIND_SET.has(a.kind)) {
      warnings.push('Skipped an unrecognized action kind.');
      continue;
    }
    const kind = a.kind as WorkspaceActionKind;
    const id = randomUUID();

    if (kind === 'create_subject') {
      const name = cleanText(a.name, 120) ?? cleanText(a.title, 120);
      if (!name) {
        warnings.push('Skipped create_subject without a valid name.');
        continue;
      }
      const existing = existingSubjectByNormName.get(normalizeMatchKey(name));
      if (existing) {
        warnings.push(`Reused existing subject "${existing.name}" instead of creating a duplicate.`);
        continue;
      }
      const refId = cleanRef(a.refId);
      const color =
        typeof a.color === 'string' && HEX_COLOR_RE.test(a.color.trim())
          ? a.color.trim().toLowerCase()
          : SUBJECT_PALETTE[paletteIdx++ % SUBJECT_PALETTE.length]!;
      actions.push({
        id,
        kind,
        refId,
        summary: `Create subject: ${name}`,
        destructive: false,
        payload: {
          name,
          code: cleanText(a.code, 40),
          professor: cleanText(a.professor, 120),
          coefficient: cleanPositiveNum(a.coefficient, 0.25, 20),
          color,
        },
      });
      continue;
    }

    if (kind === 'create_folder') {
      const name = cleanFolderName(a.name) ?? cleanFolderName(a.title);
      if (!name) {
        warnings.push('Skipped create_folder with an empty or invalid folder name (avoid "/", "\\", ".", "..").');
        continue;
      }
      const refId = cleanRef(a.refId);
      const rawParentRef = cleanRef(a.parentFolderRef);
      const aliasedParent = rawParentRef ? aliasedFolderRefs.get(rawParentRef) : undefined;
      const parentFolderId =
        (typeof a.parentFolderId === 'string' && folderById.has(a.parentFolderId) ? a.parentFolderId : null) ??
        aliasedParent?.id ??
        null;
      const parentFolderRef =
        !parentFolderId && rawParentRef && declaredFolderRefs.has(rawParentRef) && rawParentRef !== refId
          ? rawParentRef
          : null;
      if (!parentFolderRef) {
        const existing = existingFolderByParentAndName.get(`${parentFolderId ?? 'ROOT'}::${normalizeMatchKey(name)}`);
        if (existing) {
          warnings.push(`Reused existing folder "${existing.path}" instead of creating a duplicate.`);
          continue;
        }
      }
      const parentPath = parentFolderId
        ? folderById.get(parentFolderId)!.path
        : parentFolderRef
          ? resolveDeclaredFolderPath(parentFolderRef)
          : 'Documents';
      actions.push({
        id,
        kind,
        refId,
        summary: `Create folder: ${parentPath} / ${name}`,
        destructive: false,
        payload: {
          name,
          parentFolderId,
          parentFolderRef,
          parentFolderPath: parentPath,
        },
      });
      continue;
    }

    if (kind === 'create_chapter') {
      const subj = resolveSubjectBinding(a);
      const title = cleanText(a.title, 200) ?? cleanText(a.name, 200);
      const number =
        typeof a.chapterNumber === 'number' &&
        Number.isInteger(a.chapterNumber) &&
        a.chapterNumber >= 1 &&
        a.chapterNumber <= 200
          ? a.chapterNumber
          : null;
      if ((!subj.subjectId && !subj.subjectRef) || !title || number === null) {
        warnings.push('Skipped create_chapter with missing subject, chapter number, or title.');
        continue;
      }
      const difficulty =
        typeof a.difficulty === 'string' && ALLOWED_DIFFICULTIES.has(a.difficulty) ? a.difficulty : null;
      const level = typeof a.level === 'string' && ALLOWED_LEVELS.has(a.level) ? a.level : 'not_started';
      actions.push({
        id,
        kind,
        summary: `Add Ch. ${number}: ${title}${subj.subjectName ? ` (${subj.subjectName})` : ''}`,
        destructive: false,
        payload: {
          subjectId: subj.subjectId,
          subjectRef: subj.subjectRef,
          subjectName: subj.subjectName,
          number,
          title,
          description: cleanText(a.description, 1500, true),
          difficulty,
          estimatedHours: cleanPositiveNum(a.estimatedHours, 0.25, 200),
          level,
        },
      });
      continue;
    }

    if (kind === 'update_chapter') {
      const target = typeof a.targetId === 'string' ? chapterById.get(a.targetId) : undefined;
      if (!target) {
        warnings.push('Skipped update_chapter referencing an unknown chapter ID.');
        continue;
      }
      const title = cleanText(a.title, 200);
      const difficulty =
        typeof a.difficulty === 'string' && ALLOWED_DIFFICULTIES.has(a.difficulty) ? a.difficulty : null;
      const level = typeof a.level === 'string' && ALLOWED_LEVELS.has(a.level) ? a.level : null;
      const estimatedHours = cleanPositiveNum(a.estimatedHours, 0.25, 200);
      if (!title && !difficulty && !level && estimatedHours === null) {
        warnings.push('Skipped update_chapter with no valid field changes.');
        continue;
      }
      actions.push({
        id,
        kind,
        summary: `Update chapter: ${target.title}`,
        destructive: false,
        payload: {
          targetChapterId: target.id,
          targetTitle: target.title,
          title,
          difficulty,
          estimatedHours,
          level,
        },
      });
      continue;
    }

    if (kind === 'delete_chapter') {
      const target = typeof a.targetId === 'string' ? chapterById.get(a.targetId) : undefined;
      if (!target) {
        warnings.push('Skipped delete_chapter referencing an unknown chapter ID.');
        continue;
      }
      actions.push({
        id,
        kind,
        summary: `Delete chapter: Ch. ${target.number} — ${target.title}`,
        destructive: true,
        payload: {
          targetChapterId: target.id,
          targetTitle: target.title,
        },
      });
      continue;
    }

    if (kind === 'create_task') {
      const title = cleanText(a.title, 240);
      const dueDate = cleanDate(a.dueDate) ?? snapshot.todayIso;
      if (!title) {
        warnings.push('Skipped create_task without a valid title.');
        continue;
      }
      const priority =
        typeof a.priority === 'string' && ALLOWED_PRIORITIES.has(a.priority) ? a.priority : 'medium';
      const subj = resolveSubjectBinding(a);
      const subtasks = Array.isArray(a.subtasks)
        ? a.subtasks
            .map((s) => cleanText(s, 200))
            .filter((s): s is string => s !== null)
            .slice(0, 12)
        : [];
      actions.push({
        id,
        kind,
        summary: `Create task: ${title} (${dueDate})`,
        destructive: false,
        payload: {
          title,
          dueDate,
          priority,
          subjectId: subj.subjectId,
          subjectRef: subj.subjectRef,
          subjectName: subj.subjectName,
          description: cleanText(a.description, 2000, true),
          subtasks,
        },
      });
      continue;
    }

    if (kind === 'update_task') {
      const target = typeof a.targetId === 'string' ? taskById.get(a.targetId) : undefined;
      if (!target) {
        warnings.push('Skipped update_task referencing an unknown task ID.');
        continue;
      }
      const title = cleanText(a.title, 240);
      const dueDate = cleanDate(a.dueDate);
      const priority =
        typeof a.priority === 'string' && ALLOWED_PRIORITIES.has(a.priority) ? a.priority : null;
      const subj = resolveSubjectBinding(a);
      const description = cleanText(a.description, 2000, true);
      const completed = typeof a.completed === 'boolean' ? a.completed : null;
      if (!title && !dueDate && !priority && !subj.subjectId && !subj.subjectRef && !description && completed === null) {
        warnings.push('Skipped update_task with no valid field changes.');
        continue;
      }
      actions.push({
        id,
        kind,
        summary: `Update task: ${title ?? target.title}`,
        destructive: false,
        payload: {
          targetTaskId: target.id,
          targetTitle: target.title,
          title,
          dueDate,
          priority,
          subjectId: subj.subjectId,
          subjectRef: subj.subjectRef,
          subjectName: subj.subjectName,
          description,
          completed,
        },
      });
      continue;
    }

    if (kind === 'complete_task') {
      const target = typeof a.targetId === 'string' ? taskById.get(a.targetId) : undefined;
      if (!target) {
        warnings.push('Skipped complete_task referencing an unknown task ID.');
        continue;
      }
      const completed = typeof a.completed === 'boolean' ? a.completed : true;
      actions.push({
        id,
        kind,
        summary: `${completed ? 'Complete' : 'Reopen'} task: ${target.title}`,
        destructive: false,
        payload: {
          targetTaskId: target.id,
          targetTitle: target.title,
          completed,
        },
      });
      continue;
    }

    if (kind === 'delete_task') {
      const target = typeof a.targetId === 'string' ? taskById.get(a.targetId) : undefined;
      if (!target) {
        warnings.push('Skipped delete_task referencing an unknown task ID.');
        continue;
      }
      actions.push({
        id,
        kind,
        summary: `Delete task: ${target.title}`,
        destructive: true,
        payload: {
          targetTaskId: target.id,
          targetTitle: target.title,
        },
      });
      continue;
    }

    if (kind === 'create_session' || kind === 'create_exam') {
      const title = cleanText(a.title, 240);
      const subj = resolveSubjectBinding(a);
      const baseSlot = resolveWallClockRange(a.date, a.startTime, a.endTime, snapshot.timeZone);
      if (!title || (!subj.subjectId && !subj.subjectRef) || !baseSlot) {
        warnings.push(`Skipped ${kind} with missing title, subject, or valid date/time range.`);
        continue;
      }

      const requestedWeeks =
        kind === 'create_session' &&
        typeof a.repeatWeeks === 'number' &&
        Number.isInteger(a.repeatWeeks) &&
        a.repeatWeeks >= 1
          ? Math.min(MAX_REPEAT_WEEKS, a.repeatWeeks)
          : 1;
      const remainingOccurrenceBudget = Math.max(0, MAX_EXPANDED_OCCURRENCES_PER_BATCH - totalExpandedOccurrences);
      if (remainingOccurrenceBudget === 0) {
        warnings.push(`Reached the ${MAX_EXPANDED_OCCURRENCES_PER_BATCH}-session batch cap; split remaining weeks into another turn.`);
        continue;
      }
      const effectiveWeeks = Math.min(requestedWeeks, remainingOccurrenceBudget);
      if (effectiveWeeks < requestedWeeks) {
        warnings.push(
          `Clipped "${title}" from ${requestedWeeks} weeks to ${effectiveWeeks} weeks to stay within the ${MAX_EXPANDED_OCCURRENCES_PER_BATCH}-event batch limit.`,
        );
      }
      const { slots: expandedSlots, skippedDstDates } = expandWeeklyOccurrences(
        baseSlot,
        effectiveWeeks,
        snapshot.timeZone,
      );
      if (skippedDstDates.length > 0) {
        warnings.push(
          `Skipped ${skippedDstDates.length} DST transition date(s) for "${title}" (${skippedDstDates.join(', ')}).`,
        );
      }
      const normTitle = normalizeMatchKey(title);
      const subjectKey = subj.subjectId ?? subj.subjectRef ?? '';

      // Filter out exact duplicates (require BOTH subject AND title match so an exam in a lecture slot isn't dropped!)
      const nonDuplicateSlots: ResolvedTimeSlot[] = [];
      let skippedDuplicates = 0;
      let firstConflict: string | null = null;

      for (const slot of expandedSlots) {
        const sMs = Date.parse(slot.startsAt);
        const eMs = Date.parse(slot.endsAt);
        const exactDup = intervals.find(
          (iv) =>
            iv.startMs === sMs &&
            iv.endMs === eMs &&
            normalizeMatchKey(iv.title) === normTitle &&
            iv.subjectKey === subjectKey,
        );
        if (exactDup) {
          skippedDuplicates += 1;
          continue;
        }
        if (!firstConflict) {
          const overlap = intervals.find((iv) => sMs < iv.endMs && eMs > iv.startMs);
          if (overlap) {
            firstConflict = `Overlaps "${overlap.title}" (${overlap.localClock}${overlap.isExisting ? ' on calendar' : ' in this batch'})`;
          }
        }
        nonDuplicateSlots.push(slot);
        intervals.push({
          title,
          subjectKey,
          startMs: sMs,
          endMs: eMs,
          localClock: `${slot.startTime}–${slot.endTime}`,
          isExisting: false,
        });
      }

      if (nonDuplicateSlots.length === 0) {
        warnings.push(`Skipped duplicate ${kind === 'create_exam' ? 'exam' : 'session'} "${title}" (already on your calendar).`);
        continue;
      }
      if (skippedDuplicates > 0) {
        warnings.push(`Skipped ${skippedDuplicates} duplicate occurrence(s) of "${title}" already on your calendar.`);
      }

      totalExpandedOccurrences += nonDuplicateSlots.length;
      const firstSlot = nonDuplicateSlots[0]!;
      const lastSlot = nonDuplicateSlots[nonDuplicateSlots.length - 1]!;
      const sessionKind =
        kind === 'create_exam'
          ? 'exam'
          : typeof a.sessionKind === 'string' && ALLOWED_SESSION_KINDS.has(a.sessionKind)
            ? a.sessionKind
            : 'university';
      const recurrenceLabel =
        nonDuplicateSlots.length > 1
          ? ` · ×${nonDuplicateSlots.length} weeks (${firstSlot.date} → ${lastSlot.date})`
          : '';

      actions.push({
        id,
        kind,
        summary: `${kind === 'create_exam' ? 'Schedule exam' : 'Schedule session'}: ${title} (${firstSlot.date} ${firstSlot.startTime}–${firstSlot.endTime}${recurrenceLabel})`,
        destructive: false,
        ...(firstConflict ? { conflictWarning: firstConflict } : {}),
        payload: {
          title,
          kind: sessionKind,
          subjectId: subj.subjectId,
          subjectRef: subj.subjectRef,
          subjectName: subj.subjectName,
          startsAt: firstSlot.startsAt,
          endsAt: firstSlot.endsAt,
          localDate: firstSlot.date,
          localStartTime: firstSlot.startTime,
          localEndTime: firstSlot.endTime,
          repeatWeeks: nonDuplicateSlots.length,
          occurrences: nonDuplicateSlots.map((sl) => ({
            startsAt: sl.startsAt,
            endsAt: sl.endsAt,
            localDate: sl.date,
            localStartTime: sl.startTime,
            localEndTime: sl.endTime,
          })),
          timeZone: snapshot.timeZone,
          room: cleanText(a.room, 160),
          professor: cleanText(a.professor, 120),
          ...(kind === 'create_exam'
            ? {
                coefficient: cleanPositiveNum(a.coefficient, 0.25, 20),
                allowedMaterial: cleanText(a.allowedMaterial, 300),
              }
            : {}),
          description: cleanText(a.description, 2000, true),
        },
      });
      continue;
    }

    if (kind === 'update_event') {
      const target = typeof a.targetId === 'string' ? eventById.get(a.targetId) : undefined;
      if (!target) {
        warnings.push('Skipped update_event referencing an unknown event ID.');
        continue;
      }
      const title = cleanText(a.title, 240);
      const hasTimeFields = Boolean(a.date || a.startTime || a.endTime);
      const range = hasTimeFields
        ? resolveWallClockRange(a.date, a.startTime, a.endTime, snapshot.timeZone)
        : null;
      if (hasTimeFields && !range) {
        warnings.push(`Skipped invalid or incomplete rescheduled time on "${target.title}".`);
      }
      const room = cleanText(a.room, 160);
      const professor = cleanText(a.professor, 120);
      const description = cleanText(a.description, 2000, true);
      const attended = typeof a.attended === 'boolean' ? a.attended : null;
      if (!title && !range && !room && !professor && !description && attended === null) {
        warnings.push('Skipped update_event with no valid field changes.');
        continue;
      }
      actions.push({
        id,
        kind,
        summary: `Update event: ${title ?? target.title}`,
        destructive: false,
        payload: {
          targetEventId: target.id,
          targetTitle: target.title,
          title,
          startsAt: range?.startsAt ?? null,
          endsAt: range?.endsAt ?? null,
          localDate: range?.date ?? null,
          localStartTime: range?.startTime ?? null,
          localEndTime: range?.endTime ?? null,
          timeZone: snapshot.timeZone,
          room,
          professor,
          description,
          attended,
        },
      });
      continue;
    }

    if (kind === 'delete_event') {
      const target = typeof a.targetId === 'string' ? eventById.get(a.targetId) : undefined;
      if (!target) {
        warnings.push('Skipped delete_event referencing an unknown event ID.');
        continue;
      }
      actions.push({
        id,
        kind,
        summary: `Delete event: ${target.title}`,
        destructive: true,
        payload: {
          targetEventId: target.id,
          targetTitle: target.title,
        },
      });
      continue;
    }

    if (kind === 'save_staged_document') {
      if (stagedFiles.length === 0) {
        warnings.push('Skipped save_staged_document because no file is currently staged in chat.');
        continue;
      }
      const requestedFileName = cleanText(a.fileName, 240);
      const matchedFile = requestedFileName
        ? stagedFiles.find((f) => normalizeMatchKey(f.fileName) === normalizeMatchKey(requestedFileName))
        : stagedFiles.length === 1
          ? stagedFiles[0]
          : undefined;
      if (!matchedFile) {
        warnings.push('Skipped save_staged_document because the referenced staged file could not be matched.');
        continue;
      }
      if (!matchedFile.libraryCompatible) {
        warnings.push(
          `Skipped save_staged_document because "${matchedFile.fileName}" is a structured data file and cannot be uploaded directly to the Documents library.`,
        );
        continue;
      }
      if (matchedFile.duplicateDocumentId) {
        warnings.push(`Skipped save_staged_document because "${matchedFile.fileName}" already exists in Documents.`);
        continue;
      }
      const title =
        cleanText(a.title, 200) ??
        matchedFile.fileName.replace(/\.[^/.]+$/, '').replace(/[_-]+/g, ' ').trim();
      const category: DocumentCategory =
        typeof a.category === 'string' && ALLOWED_CATEGORIES.has(a.category)
          ? (a.category as DocumentCategory)
          : 'course_notes';
      const folder = resolveFolderBinding(a);
      if (folder.explicitInvalid) {
        warnings.push('Skipped save_staged_document targeting an unknown folder.');
        continue;
      }
      const subj = resolveSubjectBinding(a);
      actions.push({
        id,
        kind,
        summary: `Save "${title}" to ${folder.folderPath}`,
        destructive: false,
        payload: {
          fileId: matchedFile.fileId ?? null,
          fileName: matchedFile.fileName,
          title,
          category,
          folderId: folder.folderId,
          folderRef: folder.folderRef,
          folderPath: folder.folderPath,
          subjectId: subj.subjectId,
          subjectRef: subj.subjectRef,
          subjectName: subj.subjectName,
        },
      });
      continue;
    }

    if (kind === 'move_document') {
      const target = typeof a.targetId === 'string' ? docById.get(a.targetId) : undefined;
      if (!target) {
        warnings.push('Skipped move_document referencing an unknown document ID.');
        continue;
      }
      const moveToRoot = a.moveToRoot === true;
      const folder = resolveFolderBinding(a);
      if (!moveToRoot && folder.explicitInvalid) {
        warnings.push(`Skipped move_document for "${target.title}" because the target folder ID is unknown.`);
        continue;
      }
      const subj = resolveSubjectBinding(a);
      const title = cleanText(a.title, 200);
      const category =
        typeof a.category === 'string' && ALLOWED_CATEGORIES.has(a.category)
          ? (a.category as DocumentCategory)
          : null;
      const hasFolderChange = moveToRoot || folder.folderId !== null || folder.folderRef !== null;
      if (!hasFolderChange && !subj.subjectId && !subj.subjectRef && !title && !category) {
        warnings.push('Skipped move_document with no folder, subject, title, or category change.');
        continue;
      }
      const currentFolderPath = target.folderId
        ? folderById.get(target.folderId)?.path ?? 'Documents'
        : 'Documents';
      const targetFolderPath = moveToRoot
        ? 'Documents'
        : hasFolderChange
          ? folder.folderPath
          : currentFolderPath;
      const summary = hasFolderChange
        ? `Move "${target.title}" → ${targetFolderPath}`
        : `Update "${target.title}"`;
      actions.push({
        id,
        kind,
        summary,
        destructive: false,
        payload: {
          targetDocumentId: target.id,
          targetTitle: target.title,
          ...(hasFolderChange
            ? {
                folderId: moveToRoot ? null : folder.folderId,
                folderRef: moveToRoot ? null : folder.folderRef,
                folderPath: targetFolderPath,
              }
            : {}),
          subjectId: subj.subjectId,
          subjectRef: subj.subjectRef,
          subjectName: subj.subjectName,
          title,
          category,
        },
      });
    }
  }

  if (rawActions.length > 0 && actions.length === 0 && warnings.length > 0) {
    warnings.push('No valid actions could be prepared for confirmation. Check the notes above and retry.');
  }

  return { reply, snapshotKind, actions, warnings };
}
