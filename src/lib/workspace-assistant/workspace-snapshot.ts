import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@backend/database.types';
import { todayDateInTimeZone } from '../ai/account-proposals.ts';
import { readAllDocumentFolders } from '../workspace/documents.ts';
import type {
  WorkspaceChapterSummary,
  WorkspaceDocumentSummary,
  WorkspaceEventSummary,
  WorkspaceFolderSummary,
  WorkspaceLiveSnapshot,
  WorkspaceSnapshotDisplayKind,
  WorkspaceSubjectSummary,
  WorkspaceTaskSummary,
} from './types.ts';

type Client = SupabaseClient<Database>;

export interface WorkspaceUiSnapshotItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string | null;
  readonly meta: string | null;
  readonly badge: string | null;
}

export interface WorkspaceUiSnapshotCard {
  readonly kind: Exclude<WorkspaceSnapshotDisplayKind, null>;
  readonly title: string;
  readonly items: readonly WorkspaceUiSnapshotItem[];
}

function formatNowLocalIso(now: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
    return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
  } catch {
    return now.toISOString().slice(0, 16);
  }
}

function formatEventMeta(startsAt: string, endsAt: string, timeZone: string): string {
  try {
    const start = new Date(startsAt);
    const end = new Date(endsAt);
    const dayStr = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
    }).format(start);
    const startClock = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(start);
    const endClock = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(end);
    return `${dayStr} · ${startClock}–${endClock}`;
  } catch {
    return startsAt.slice(0, 16);
  }
}

function formatLocalEventParts(
  iso: string,
  timeZone: string,
): { readonly date: string; readonly time: string } {
  try {
    const dt = new Date(iso);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(dt);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
    return {
      date: `${get('year')}-${get('month')}-${get('day')}`,
      time: `${get('hour')}:${get('minute')}`,
    };
  } catch {
    return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
  }
}

export async function loadWorkspaceLiveSnapshot(
  client: Client,
  timeZone: string,
  now = new Date(),
  studentName?: string | null,
): Promise<WorkspaceLiveSnapshot> {
  let safeTz = timeZone.trim() || 'UTC';
  let todayIso: string;
  try {
    todayIso = todayDateInTimeZone(safeTz, now);
  } catch {
    safeTz = 'UTC';
    todayIso = todayDateInTimeZone('UTC', now);
  }

  const windowStartIso = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const nearWindowEndIso = new Date(now.getTime() + 31 * 24 * 60 * 60 * 1000).toISOString();
  const examWindowEndIso = new Date(now.getTime() + 180 * 24 * 60 * 60 * 1000).toISOString();

  const [subjectsRes, foldersRes, tasksRes, nearEventsRes, futureExamsRes, chaptersRes, docsRes] =
    await Promise.all([
      client
        .from('subjects')
        .select('id,name,code,professor,color')
        .order('name')
        .limit(50),
      readAllDocumentFolders(client).catch((): WorkspaceFolderSummary[] => [
        { id: null, name: 'Documents', parentId: null, path: 'Documents' },
      ]),
      client
        .from('tasks')
        .select('id,title,due_date,priority,completed,subject_id')
        .order('completed', { ascending: true })
        .order('due_date', { ascending: true })
        .limit(60),
      client
        .from('calendar_events')
        .select('id,title,kind,starts_at,ends_at,room,professor,subject_id')
        .gte('ends_at', windowStartIso)
        .lte('starts_at', nearWindowEndIso)
        .order('starts_at', { ascending: true })
        .limit(110),
      client
        .from('calendar_events')
        .select('id,title,kind,starts_at,ends_at,room,professor,subject_id')
        .eq('kind', 'exam')
        .gte('ends_at', windowStartIso)
        .lte('starts_at', examWindowEndIso)
        .order('starts_at', { ascending: true })
        .limit(30),
      client
        .from('chapters')
        .select('id,subject_id,number,title,level,difficulty,estimated_hours')
        .order('number', { ascending: true })
        .limit(80),
      client
        .from('library_documents')
        .select('id,title,file_name,folder_id,subject_id,category')
        .order('created_at', { ascending: false })
        .limit(60),
    ]);

  // Merge near-term events (next 21d) + all upcoming exams (up to 180d) without duplicates
  // so a heavy recurring timetable can never crowd out future exams!
  const eventById = new Map<string, NonNullable<typeof nearEventsRes.data>[number]>();
  for (const e of nearEventsRes.data ?? []) eventById.set(e.id, e);
  for (const e of futureExamsRes.data ?? []) eventById.set(e.id, e);
  const mergedEvents = [...eventById.values()].sort((a, b) => a.starts_at.localeCompare(b.starts_at));

  const subjects: WorkspaceSubjectSummary[] = (subjectsRes.data ?? []).map((s) => ({
    id: s.id,
    name: s.name,
    code: s.code ?? null,
    professor: s.professor ?? null,
    color: s.color ?? null,
  }));

  const folders: WorkspaceFolderSummary[] = foldersRes.map((f) => ({
    id: f.id,
    name: f.name,
    parentId: f.parentId,
    path: f.path,
  }));

  const tasks: WorkspaceTaskSummary[] = (tasksRes.data ?? []).map((t) => ({
    id: t.id,
    title: t.title,
    dueDate: t.due_date,
    priority: t.priority === 'high' || t.priority === 'low' ? t.priority : 'medium',
    completed: Boolean(t.completed),
    subjectId: t.subject_id ?? null,
  }));

  const events: WorkspaceEventSummary[] = mergedEvents.map((e) => {
    const startLocal = formatLocalEventParts(e.starts_at, safeTz);
    const endLocal = formatLocalEventParts(e.ends_at, safeTz);
    return {
      id: e.id,
      title: e.title,
      kind: e.kind === 'exam' || e.kind === 'revision' ? e.kind : 'university',
      startsAt: e.starts_at,
      endsAt: e.ends_at,
      localDate: startLocal.date,
      localStartTime: startLocal.time,
      localEndTime: endLocal.time,
      room: e.room ?? null,
      professor: e.professor ?? null,
      subjectId: e.subject_id,
    };
  });

  const chapters: WorkspaceChapterSummary[] = (chaptersRes.data ?? []).map((c) => ({
    id: c.id,
    subjectId: c.subject_id,
    number: c.number,
    title: c.title,
    level: c.level,
    difficulty: c.difficulty ?? null,
    estimatedHours: c.estimated_hours ?? null,
  }));

  const documents: WorkspaceDocumentSummary[] = (docsRes.data ?? [])
    .filter((d): d is typeof d & { id: string } => typeof d.id === 'string' && d.id.length > 0)
    .map((d) => ({
      id: d.id,
      title: d.title ?? d.file_name ?? 'Document',
      fileName: d.file_name ?? d.title ?? 'Document',
      folderId: d.folder_id ?? null,
      subjectId: d.subject_id ?? null,
      category: d.category ?? 'course_notes',
    }));

  const cleanStudentName =
    typeof studentName === 'string' && studentName.trim().length > 0
      ? studentName.trim().slice(0, 80)
      : null;

  return {
    studentName: cleanStudentName,
    timeZone: safeTz,
    todayIso,
    nowLocalIso: formatNowLocalIso(now, safeTz),
    subjects,
    folders,
    tasks,
    events,
    chapters,
    documents,
  };
}

export function buildUiSnapshotCard(
  snapshot: WorkspaceLiveSnapshot,
  kind: WorkspaceSnapshotDisplayKind,
): WorkspaceUiSnapshotCard | null {
  if (!kind) return null;
  const subjectNameById = new Map(snapshot.subjects.map((s) => [s.id, s.name]));
  const folderPathById = new Map(snapshot.folders.filter((f) => f.id !== null).map((f) => [f.id!, f.path]));

  if (kind === 'schedule') {
    const nowMs = Date.now();
    const upcoming = snapshot.events.filter((e) => Date.parse(e.endsAt) >= nowMs).slice(0, 12);
    return {
      kind: 'schedule',
      title: 'Upcoming schedule',
      items: upcoming.map((e) => ({
        id: e.id,
        title: e.title,
        subtitle: [subjectNameById.get(e.subjectId) ?? null, e.room].filter(Boolean).join(' · ') || null,
        meta: formatEventMeta(e.startsAt, e.endsAt, snapshot.timeZone),
        badge: e.kind === 'exam' ? 'Exam' : e.kind === 'revision' ? 'Revision' : 'Class',
      })),
    };
  }

  if (kind === 'tasks') {
    const pending = snapshot.tasks.filter((t) => !t.completed).slice(0, 14);
    return {
      kind: 'tasks',
      title: 'Pending tasks',
      items: pending.map((t) => ({
        id: t.id,
        title: t.title,
        subtitle: t.subjectId ? subjectNameById.get(t.subjectId) ?? null : null,
        meta: t.dueDate < snapshot.todayIso ? `Overdue · ${t.dueDate}` : `Due ${t.dueDate}`,
        badge: t.priority.toUpperCase(),
      })),
    };
  }

  if (kind === 'documents') {
    return {
      kind: 'documents',
      title: 'Documents library',
      items: snapshot.documents.slice(0, 14).map((d) => ({
        id: d.id,
        title: d.title,
        subtitle: [
          d.folderId ? folderPathById.get(d.folderId) ?? 'Documents' : 'Documents',
          d.subjectId ? subjectNameById.get(d.subjectId) ?? null : null,
        ]
          .filter(Boolean)
          .join(' · '),
        meta: d.fileName,
        badge: d.category.replace('_', ' '),
      })),
    };
  }

  return {
    kind: 'subjects',
    title: 'Your subjects',
    items: snapshot.subjects.slice(0, 16).map((s) => ({
      id: s.id,
      title: s.name,
      subtitle: [s.code, s.professor].filter(Boolean).join(' · ') || null,
      meta: `${snapshot.chapters.filter((c) => c.subjectId === s.id).length} chapters`,
      badge: 'Subject',
    })),
  };
}
