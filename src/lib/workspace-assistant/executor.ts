import { MAX_EXPANDED_OCCURRENCES_PER_BATCH, MAX_REPEAT_WEEKS } from './validator.ts';
import type {
  WorkspaceActionExecutionItemResult,
  WorkspaceActionProposal,
  WorkspaceBatchExecutionResult,
} from './types.ts';

interface MutationError {
  readonly message?: string;
}

interface InsertChain {
  select(columns: string): {
    single(): Promise<{ readonly data: { readonly id?: string } | null; readonly error: MutationError | null }>;
  } & PromiseLike<{ readonly data: readonly { readonly id?: string }[] | null; readonly error: MutationError | null }>;
}

interface UpdateDeleteChain {
  eq(column: string, value: string): {
    select(columns: string): {
      maybeSingle(): Promise<{ readonly data: { readonly id?: string } | null; readonly error: MutationError | null }>;
    };
  };
}

interface SelectRow {
  readonly id?: string;
  readonly name?: string;
  readonly title?: string;
  readonly number?: number;
  readonly due_date?: string;
  readonly subject_id?: string | null;
  readonly starts_at?: string;
  readonly ends_at?: string;
}

interface SelectQueryChain {
  eq(column: string, value: string): SelectQueryChain;
  is(column: string, value: null): SelectQueryChain;
  gte(column: string, value: string): SelectQueryChain;
  lte(column: string, value: string): SelectQueryChain;
  limit(count: number): Promise<{ readonly data: readonly SelectRow[] | null; readonly error: MutationError | null }>;
}

export interface WorkspaceMutationClient {
  rpc?: (
    fn: string,
    args?: Record<string, unknown>,
  ) => Promise<{ readonly data: unknown; readonly error: MutationError | null }>;
  from(table: string): {
    select?: (columns: string) => SelectQueryChain;
    insert(
      row: Record<string, unknown> | Record<string, unknown>[],
    ): InsertChain & PromiseLike<{ readonly error: MutationError | null }>;
    update(patch: Record<string, unknown>): UpdateDeleteChain;
    delete(): UpdateDeleteChain;
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const ALLOWED_PRIORITIES = new Set(['high', 'medium', 'low']);
const ALLOWED_SESSION_KINDS = new Set(['university', 'revision', 'exam']);
const ALLOWED_DIFFICULTIES = new Set(['easy', 'medium', 'hard']);
const ALLOWED_LEVELS = new Set(['not_started', 'beginner', 'intermediate', 'mastered']);
const ALLOWED_CATEGORIES = new Set(['course_notes', 'problem_set', 'past_exam', 'summary', 'schedule']);
const INVALID_FOLDER_CHARS_RE = /[\/\\\u0000-\u001f\u007f]/u;

function normEq(a: string | undefined | null, b: string): boolean {
  return typeof a === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();
}

function strOrNull(v: unknown, maxLen: number): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.replace(/\u0000/g, '').trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : null;
}

function uuidOrNull(v: unknown): string | null {
  return typeof v === 'string' && UUID_RE.test(v.trim()) ? v.trim() : null;
}

function numOrNull(v: unknown, min: number, max: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) return null;
  return v;
}

function extractRpcRecordId(data: unknown): string | null {
  if (typeof data === 'string' && data.trim().length > 0) return data.trim();
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const id = (data as { id?: unknown }).id;
    if (typeof id === 'string' && id.trim().length > 0) return id.trim();
  }
  return null;
}

function orderActionsTopologically(actions: readonly WorkspaceActionProposal[]): WorkspaceActionProposal[] {
  const subjects: WorkspaceActionProposal[] = [];
  const folders: WorkspaceActionProposal[] = [];
  const rest: WorkspaceActionProposal[] = [];

  for (const a of actions) {
    if (a.kind === 'create_subject') subjects.push(a);
    else if (a.kind === 'create_folder') folders.push(a);
    else rest.push(a);
  }

  const orderedFolders: WorkspaceActionProposal[] = [];
  const remainingFolders = [...folders];
  const resolvedFolderRefs = new Set<string>();
  let progress = true;
  while (remainingFolders.length > 0 && progress) {
    progress = false;
    for (let i = 0; i < remainingFolders.length; i += 1) {
      const f = remainingFolders[i]!;
      const parentRef = typeof f.payload.parentFolderRef === 'string' ? f.payload.parentFolderRef : null;
      if (!parentRef || resolvedFolderRefs.has(parentRef)) {
        orderedFolders.push(f);
        if (f.refId) resolvedFolderRefs.add(f.refId);
        remainingFolders.splice(i, 1);
        i -= 1;
        progress = true;
      }
    }
  }
  orderedFolders.push(...remainingFolders);

  return [...subjects, ...orderedFolders, ...rest];
}

interface EventOccurrence {
  readonly startsAt: string;
  readonly endsAt: string;
}

function extractEventOccurrences(p: Record<string, unknown>, isExam: boolean): EventOccurrence[] {
  const rawList = !isExam && Array.isArray(p.occurrences) ? p.occurrences : null;
  const out: EventOccurrence[] = [];
  const candidates =
    rawList && rawList.length > 0
      ? rawList.slice(0, MAX_REPEAT_WEEKS)
      : [{ startsAt: p.startsAt, endsAt: p.endsAt }];

  for (const item of candidates) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const startsAt = strOrNull(rec.startsAt, 40);
    const endsAt = strOrNull(rec.endsAt, 40);
    if (!startsAt || !endsAt) continue;
    const diffMs = Date.parse(endsAt) - Date.parse(startsAt);
    if (!Number.isFinite(diffMs) || diffMs < 60_000 || diffMs > 24 * 60 * 60 * 1000) {
      throw new Error('Event duration must be between 1 minute and 24 hours.');
    }
    out.push({ startsAt, endsAt });
  }
  return out;
}

export async function executeWorkspaceActionBatch(
  client: WorkspaceMutationClient,
  rawActions: readonly WorkspaceActionProposal[],
  preResolvedRefs?: {
    readonly subjectRefs?: Readonly<Record<string, string>>;
    readonly folderRefs?: Readonly<Record<string, string>>;
  },
): Promise<WorkspaceBatchExecutionResult> {
  const ordered = orderActionsTopologically(rawActions);
  const subjectRefs: Record<string, string> = { ...(preResolvedRefs?.subjectRefs ?? {}) };
  const folderRefs: Record<string, string> = { ...(preResolvedRefs?.folderRefs ?? {}) };
  const results: WorkspaceActionExecutionItemResult[] = [];
  let totalProcessedOccurrences = 0;

  const resolveSubjectId = (p: Record<string, unknown>): string | null => {
    const direct = uuidOrNull(p.subjectId);
    if (direct) return direct;
    const ref = typeof p.subjectRef === 'string' ? p.subjectRef.trim() : '';
    if (!ref) return null;
    if (!subjectRefs[ref]) {
      throw new Error('Referenced subject was not created. Confirm the new subject first.');
    }
    return subjectRefs[ref]!;
  };

  const resolveFolderId = (p: Record<string, unknown>): string | null => {
    const direct = uuidOrNull(p.folderId);
    if (direct) return direct;
    const ref = typeof p.folderRef === 'string' ? p.folderRef.trim() : '';
    if (!ref) return null;
    if (!folderRefs[ref]) {
      throw new Error('Referenced folder was not created. Confirm the new folder first.');
    }
    return folderRefs[ref]!;
  };

  for (const action of ordered) {
    const p = action.payload;
    try {
      if (action.kind === 'save_staged_document') {
        results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: null });
        continue;
      }

      if (action.kind === 'create_subject') {
        const name = strOrNull(p.name, 120);
        if (!name) throw new Error('Subject name is required.');

        // Idempotency guard using exact JS case-insensitive equality (avoids PostgREST ilike `*` wildcard bug!)
        const table = client.from('subjects');
        if (typeof table.select === 'function') {
          const existing = await table.select('id,name').limit(200);
          const hit = !existing.error
            ? (existing.data ?? []).find((row) => normEq(row.name, name))
            : undefined;
          if (hit?.id) {
            if (action.refId) subjectRefs[action.refId] = hit.id;
            results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: hit.id, createdIds: [] });
            continue;
          }
        }

        const color = typeof p.color === 'string' && HEX_COLOR_RE.test(p.color) ? p.color : '#38bdf8';
        const row: Record<string, unknown> = {
          name,
          color,
          code: strOrNull(p.code, 40),
          professor: strOrNull(p.professor, 120),
          coefficient: numOrNull(p.coefficient, 0.25, 20),
        };
        const res = await table.insert(row).select('id').single();
        if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Failed to create subject.');
        if (action.refId) subjectRefs[action.refId] = res.data.id;
        results.push({
          actionId: action.id,
          kind: action.kind,
          ok: true,
          createdId: res.data.id,
          createdIds: [res.data.id],
        });
        continue;
      }

      if (action.kind === 'create_folder') {
        const name = strOrNull(p.name, 120);
        if (!name || name === '.' || name === '..' || INVALID_FOLDER_CHARS_RE.test(name)) {
          throw new Error('Folder name is invalid (cannot contain "/", "\\", ".", or "..").');
        }
        const parentRef = typeof p.parentFolderRef === 'string' ? p.parentFolderRef.trim() : '';
        let parentId = uuidOrNull(p.parentFolderId);
        if (!parentId && parentRef) {
          if (!folderRefs[parentRef]) {
            throw new Error('Referenced parent folder was not created. Confirm the parent folder first.');
          }
          parentId = folderRefs[parentRef]!;
        }

        // Idempotency guard: exact parent_id + JS case-insensitive name match
        const table = client.from('document_folders');
        if (typeof table.select === 'function') {
          const baseQ = table.select('id,name');
          const siblings = await (parentId ? baseQ.eq('parent_id', parentId) : baseQ.is('parent_id', null)).limit(200);
          const hit = !siblings.error
            ? (siblings.data ?? []).find((row) => normEq(row.name, name))
            : undefined;
          if (hit?.id) {
            if (action.refId) folderRefs[action.refId] = hit.id;
            results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: hit.id, createdIds: [] });
            continue;
          }
        }

        const res = await table.insert({ name, parent_id: parentId }).select('id').single();
        if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Failed to create folder.');
        if (action.refId) folderRefs[action.refId] = res.data.id;
        results.push({
          actionId: action.id,
          kind: action.kind,
          ok: true,
          createdId: res.data.id,
          createdIds: [res.data.id],
        });
        continue;
      }

      if (action.kind === 'create_chapter') {
        const subjectId = resolveSubjectId(p);
        const title = strOrNull(p.title, 200);
        const number = typeof p.number === 'number' && Number.isInteger(p.number) && p.number >= 1 ? p.number : null;
        if (!subjectId || !title || number === null) {
          throw new Error('Chapter requires a valid subject, number, and title.');
        }

        // Idempotency guard: exact (subject_id, number) match prevents duplicate chapters on network retry
        const chTable = client.from('chapters');
        if (typeof chTable.select === 'function') {
          const existing = await chTable.select('id,number').eq('subject_id', subjectId).limit(200);
          const hit = !existing.error
            ? (existing.data ?? []).find((row) => row.number === number)
            : undefined;
          if (hit?.id) {
            results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: hit.id, createdIds: [] });
            continue;
          }
        }

        const difficulty =
          typeof p.difficulty === 'string' && ALLOWED_DIFFICULTIES.has(p.difficulty) ? p.difficulty : null;
        const level = typeof p.level === 'string' && ALLOWED_LEVELS.has(p.level) ? p.level : 'not_started';
        const res = await chTable
          .insert({
            subject_id: subjectId,
            number,
            title,
            description: strOrNull(p.description, 1500),
            difficulty,
            estimated_hours: numOrNull(p.estimatedHours, 0.25, 200),
            level,
          })
          .select('id')
          .single();
        if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Failed to create chapter.');
        results.push({
          actionId: action.id,
          kind: action.kind,
          ok: true,
          createdId: res.data.id,
          createdIds: [res.data.id],
        });
        continue;
      }

      if (action.kind === 'update_chapter') {
        const targetId = uuidOrNull(p.targetChapterId);
        if (!targetId) throw new Error('Invalid chapter ID.');
        const patch: Record<string, unknown> = {};
        const title = strOrNull(p.title, 200);
        if (title) patch.title = title;
        if (typeof p.difficulty === 'string' && ALLOWED_DIFFICULTIES.has(p.difficulty)) patch.difficulty = p.difficulty;
        if (typeof p.level === 'string' && ALLOWED_LEVELS.has(p.level)) patch.level = p.level;
        const hours = numOrNull(p.estimatedHours, 0.25, 200);
        if (hours !== null) patch.estimated_hours = hours;
        if (Object.keys(patch).length === 0) throw new Error('No chapter updates specified.');
        const res = await client.from('chapters').update(patch).eq('id', targetId).select('id').maybeSingle();
        if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Chapter not found.');
        results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: targetId });
        continue;
      }

      if (action.kind === 'delete_chapter') {
        const targetId = uuidOrNull(p.targetChapterId);
        if (!targetId) throw new Error('Invalid chapter ID.');
        const res = await client.from('chapters').delete().eq('id', targetId).select('id').maybeSingle();
        if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Chapter not found.');
        results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: targetId });
        continue;
      }

      if (action.kind === 'create_task') {
        const title = strOrNull(p.title, 240);
        const dueDate = typeof p.dueDate === 'string' && DATE_RE.test(p.dueDate) ? p.dueDate : null;
        if (!title || !dueDate) throw new Error('Task requires a valid title and dueDate.');
        const subjectId = resolveSubjectId(p);
        const priority =
          typeof p.priority === 'string' && ALLOWED_PRIORITIES.has(p.priority) ? p.priority : 'medium';
        const description = strOrNull(p.description, 2000);
        const subtasks = Array.isArray(p.subtasks)
          ? p.subtasks
              .map((s) => strOrNull(s, 200))
              .filter((s): s is string => s !== null)
              .slice(0, 12)
          : [];

        // Idempotency guard: exact normalized (title, due_date, subject_id) match prevents duplicate tasks on retry
        const taskTable = client.from('tasks');
        if (typeof taskTable.select === 'function') {
          const baseQ = taskTable.select('id,title,due_date,subject_id').eq('due_date', dueDate);
          const existing = await (subjectId ? baseQ.eq('subject_id', subjectId) : baseQ.is('subject_id', null)).limit(100);
          const hit = !existing.error
            ? (existing.data ?? []).find((row) => normEq(row.title, title))
            : undefined;
          if (hit?.id) {
            results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: hit.id, createdIds: [] });
            continue;
          }
        }

        // Prefer atomic Postgres `save_task` RPC (returns full JSONB task row `{ id, ... }`)
        if (typeof client.rpc === 'function') {
          const rpcRes = await client.rpc('save_task', {
            p_subject_id: subjectId,
            p_title: title,
            p_due_date: dueDate,
            p_priority: priority,
            p_description: description ?? undefined,
            p_subtasks: subtasks.map((text) => ({ text, completed: false })),
          });
          const createdId = extractRpcRecordId(rpcRes.data);
          if (rpcRes.error || !createdId) {
            throw new Error(rpcRes.error?.message || 'Failed to create task.');
          }
          results.push({ actionId: action.id, kind: action.kind, ok: true, createdId, createdIds: [createdId] });
          continue;
        }

        const res = await taskTable
          .insert({
            title,
            due_date: dueDate,
            priority,
            subject_id: subjectId,
            description,
          })
          .select('id')
          .single();
        if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Failed to create task.');
        const taskId = res.data.id;
        if (subtasks.length > 0) {
          const subRows = subtasks.map((text, idx) => ({
            task_id: taskId,
            text,
            completed: false,
            position: idx,
          }));
          const subRes = await client.from('subtasks').insert(subRows);
          if (subRes.error) {
            throw new Error(subRes.error.message || 'Task created, but subtasks failed to save.');
          }
        }
        results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: taskId, createdIds: [taskId] });
        continue;
      }

      if (action.kind === 'update_task') {
        const targetId = uuidOrNull(p.targetTaskId);
        if (!targetId) throw new Error('Invalid task ID.');
        const patch: Record<string, unknown> = {};
        const title = strOrNull(p.title, 240);
        if (title) patch.title = title;
        if (typeof p.dueDate === 'string' && DATE_RE.test(p.dueDate)) patch.due_date = p.dueDate;
        if (typeof p.priority === 'string' && ALLOWED_PRIORITIES.has(p.priority)) patch.priority = p.priority;
        const subj = resolveSubjectId(p);
        if (subj) patch.subject_id = subj;
        const desc = strOrNull(p.description, 2000);
        if (desc !== null) patch.description = desc;
        if (typeof p.completed === 'boolean') patch.completed = p.completed;
        if (Object.keys(patch).length === 0) throw new Error('No task updates specified.');
        const res = await client.from('tasks').update(patch).eq('id', targetId).select('id').maybeSingle();
        if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Task not found.');
        results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: targetId });
        continue;
      }

      if (action.kind === 'complete_task') {
        const targetId = uuidOrNull(p.targetTaskId);
        if (!targetId) throw new Error('Invalid task ID.');
        const completed = typeof p.completed === 'boolean' ? p.completed : true;
        const res = await client.from('tasks').update({ completed }).eq('id', targetId).select('id').maybeSingle();
        if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Task not found.');
        results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: targetId });
        continue;
      }

      if (action.kind === 'delete_task') {
        const targetId = uuidOrNull(p.targetTaskId);
        if (!targetId) throw new Error('Invalid task ID.');
        const res = await client.from('tasks').delete().eq('id', targetId).select('id').maybeSingle();
        if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Task not found.');
        results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: targetId });
        continue;
      }

      if (action.kind === 'create_session' || action.kind === 'create_exam') {
        const title = strOrNull(p.title, 240);
        const subjectId = resolveSubjectId(p);
        const timeZone = strOrNull(p.timeZone, 80) ?? 'UTC';
        const occurrences = extractEventOccurrences(p, action.kind === 'create_exam');
        if (!title || !subjectId || occurrences.length === 0) {
          throw new Error('Calendar event requires title, subject, startsAt, and endsAt.');
        }
        // Count ALL processed occurrences (including duplicates) against batch cap!
        if (totalProcessedOccurrences + occurrences.length > MAX_EXPANDED_OCCURRENCES_PER_BATCH) {
          throw new Error(`Batch exceeds the ${MAX_EXPANDED_OCCURRENCES_PER_BATCH}-event limit.`);
        }
        totalProcessedOccurrences += occurrences.length;

        const kind =
          action.kind === 'create_exam'
            ? 'exam'
            : typeof p.kind === 'string' && ALLOWED_SESSION_KINDS.has(p.kind)
              ? p.kind
              : 'university';

        const table = client.from('calendar_events');

        // 1 query per action to fetch existing events in [minStart, maxStart] for this subject
        const existingBySlot = new Map<string, string>();
        if (typeof table.select === 'function') {
          const sortedStarts = occurrences.map((o) => o.startsAt).sort();
          const minStart = sortedStarts[0]!;
          const maxStart = sortedStarts[sortedStarts.length - 1]!;
          const existingRes = await table
            .select('id,title,starts_at,ends_at')
            .eq('subject_id', subjectId)
            .gte('starts_at', minStart)
            .lte('starts_at', maxStart)
            .limit(200);
          if (!existingRes.error && existingRes.data) {
            for (const row of existingRes.data) {
              if (row.id && row.starts_at && row.ends_at && normEq(row.title, title)) {
                existingBySlot.set(`${Date.parse(row.starts_at)}::${Date.parse(row.ends_at)}`, row.id);
              }
            }
          }
        }

        const rowsToInsert: Record<string, unknown>[] = [];
        let firstExistingId: string | null = null;
        for (const occ of occurrences) {
          const slotKey = `${Date.parse(occ.startsAt)}::${Date.parse(occ.endsAt)}`;
          const dupId = existingBySlot.get(slotKey);
          if (dupId) {
            firstExistingId ??= dupId;
            continue;
          }
          rowsToInsert.push({
            title,
            kind,
            subject_id: subjectId,
            starts_at: occ.startsAt,
            ends_at: occ.endsAt,
            time_zone: timeZone,
            room: strOrNull(p.room, 160),
            professor: strOrNull(p.professor, 120),
            description: strOrNull(p.description, 2000),
            ...(action.kind === 'create_exam'
              ? {
                  coefficient: numOrNull(p.coefficient, 0.25, 20),
                  allowed_material: strOrNull(p.allowedMaterial, 300),
                }
              : {}),
          });
        }

        let createdId: string | null = firstExistingId;
        const createdIds: string[] = [];
        if (rowsToInsert.length === 1) {
          const res = await table.insert(rowsToInsert[0]!).select('id').single();
          if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Failed to schedule event.');
          createdId = res.data.id;
          createdIds.push(res.data.id);
        } else if (rowsToInsert.length > 1) {
          const res = await table.insert(rowsToInsert).select('id');
          if (res.error || !res.data || res.data.length === 0) {
            throw new Error(res.error?.message || 'Failed to schedule recurring events.');
          }
          for (const row of res.data) {
            if (row.id) createdIds.push(row.id);
          }
          createdId = createdIds[0] ?? createdId;
        }

        results.push({
          actionId: action.id,
          kind: action.kind,
          ok: true,
          createdId,
          createdIds,
        });
        continue;
      }

      if (action.kind === 'update_event') {
        const targetId = uuidOrNull(p.targetEventId);
        if (!targetId) throw new Error('Invalid event ID.');
        const patch: Record<string, unknown> = {};
        const title = strOrNull(p.title, 240);
        if (title) patch.title = title;
        const startsAt = strOrNull(p.startsAt, 40);
        const endsAt = strOrNull(p.endsAt, 40);
        if (startsAt && endsAt) {
          const diffMs = Date.parse(endsAt) - Date.parse(startsAt);
          if (!Number.isFinite(diffMs) || diffMs < 60_000 || diffMs > 24 * 60 * 60 * 1000) {
            throw new Error('Event duration must be between 1 minute and 24 hours.');
          }
          patch.starts_at = startsAt;
          patch.ends_at = endsAt;
          const tz = strOrNull(p.timeZone, 80);
          if (tz) patch.time_zone = tz;
        }
        const room = strOrNull(p.room, 160);
        if (room !== null) patch.room = room;
        const prof = strOrNull(p.professor, 120);
        if (prof !== null) patch.professor = prof;
        const desc = strOrNull(p.description, 2000);
        if (desc !== null) patch.description = desc;
        if (typeof p.attended === 'boolean') patch.attended = p.attended;
        if (Object.keys(patch).length === 0) throw new Error('No event updates specified.');
        const res = await client.from('calendar_events').update(patch).eq('id', targetId).select('id').maybeSingle();
        if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Event not found.');
        results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: targetId });
        continue;
      }

      if (action.kind === 'delete_event') {
        const targetId = uuidOrNull(p.targetEventId);
        if (!targetId) throw new Error('Invalid event ID.');
        const res = await client.from('calendar_events').delete().eq('id', targetId).select('id').maybeSingle();
        if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Event not found.');
        results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: targetId });
        continue;
      }

      if (action.kind === 'move_document') {
        const targetId = uuidOrNull(p.targetDocumentId);
        if (!targetId) throw new Error('Invalid document ID.');
        const patch: Record<string, unknown> = {};
        if ('folderId' in p || 'folderRef' in p) {
          patch.folder_id = resolveFolderId(p);
        }
        const subj = resolveSubjectId(p);
        if (subj) patch.subject_id = subj;
        const title = strOrNull(p.title, 200);
        if (title) patch.title = title;
        if (typeof p.category === 'string' && ALLOWED_CATEGORIES.has(p.category)) {
          patch.category = p.category;
        }
        if (Object.keys(patch).length === 0) throw new Error('No document updates specified.');
        const res = await client.from('documents').update(patch).eq('id', targetId).select('id').maybeSingle();
        if (res.error || !res.data?.id) throw new Error(res.error?.message || 'Document not found.');
        results.push({ actionId: action.id, kind: action.kind, ok: true, createdId: targetId });
        continue;
      }

      results.push({ actionId: action.id, kind: action.kind, ok: false, error: 'Unsupported action kind.' });
    } catch (err) {
      results.push({
        actionId: action.id,
        kind: action.kind,
        ok: false,
        error: err instanceof Error ? err.message : 'Action execution failed.',
      });
    }
  }

  return {
    ok: results.every((r) => r.ok),
    results,
    resolvedSubjectRefs: subjectRefs,
    resolvedFolderRefs: folderRefs,
  };
}
