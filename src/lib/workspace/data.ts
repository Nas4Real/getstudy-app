import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Tables } from '@backend/database.types';
import type { ChapterData, ExamData, SessionAttachedFile, SessionData, SubjectData, TaskData } from '@/types';
import { formatSessionDuration, formatStartsIn, instantDate, printClockTime } from './dates';
import { normalizeSessionNotes } from './sessionNotes';
import { mergeExamAttachedFiles } from './attachedFiles';

export type Client = SupabaseClient<Database>;
export type SubjectRow = Tables<'subjects'>;
export type EventRow = Tables<'calendar_events'>;
type TaskRow = Tables<'tasks'>;
type ChapterRow = Tables<'chapters'>;
type SubtaskRow = Tables<'subtasks'>;

export function check<T>(result: { data: T; error: { message: string } | null }) {
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

function subjectFor(subjects: SubjectRow[], id: string | null) {
  return subjects.find((subject) => subject.id === id);
}

export function toTask(row: TaskRow, subjects: SubjectRow[], subtasks?: SubtaskRow[]): TaskData {
  const subject = subjectFor(subjects, row.subject_id);
  return {
    id: row.id, subjectId: row.subject_id ?? undefined, title: row.title, subject: subject?.name ?? 'No subject',
    subjectColor: subject?.color, dueDate: row.due_date,
    priority: row.priority === 'high' ? 'High' : row.priority === 'medium' ? 'Medium' : 'Low',
    description: row.description ?? undefined, completed: row.completed,
    subtasks: subtasks?.map(({ id, text, completed }) => ({ id, text, completed })),
  };
}

export type DashboardEventRow = EventRow & {
  notes?: string[] | null;
  notes_version?: number | null;
  attached_files_count?: number | null;
};

export function toSession(row: DashboardEventRow, subjects: SubjectRow[], zone: string, now = Date.now()): SessionData {
  const subject = subjectFor(subjects, row.subject_id);
  const status: SessionData['status'] =
    Date.parse(row.ends_at) <= now ? 'past' : Date.parse(row.starts_at) <= now ? 'current' : 'upcoming';
  const notes = Array.isArray(row.notes) ? row.notes.filter((n): n is string => typeof n === 'string') : [];
  const notesVersion = typeof row.notes_version === 'number' && Number.isInteger(row.notes_version) && row.notes_version >= 0
    ? row.notes_version
    : 0;
  const filesCount = typeof row.attached_files_count === 'number' && row.attached_files_count > 0 ? row.attached_files_count : 0;
  return {
    id: row.id, subjectId: row.subject_id, title: row.title,
    subject: subject?.name ?? 'Subject', subjectColor: subject?.color,
    startsAt: row.starts_at, endsAt: row.ends_at, timeZone: row.time_zone, attended: row.attended,
    date: instantDate(row.starts_at, zone), time: printClockTime(row.starts_at, zone) + ' – ' + printClockTime(row.ends_at, zone),
    duration: formatSessionDuration(row.starts_at, row.ends_at),
    startsIn: status === 'upcoming' ? formatStartsIn(row.starts_at, now) : undefined,
    room: row.room ?? undefined, professor: row.professor ?? undefined,
    notes, notesVersion, filesCount,
    description: row.description ?? undefined, type: row.kind,
    status,
  };
}

export function toExam(row: DashboardEventRow, subjects: SubjectRow[], zone: string, chapters: ChapterData[] = []): ExamData {
  const session = toSession(row, subjects, zone);
  const days = Math.max(0, Math.ceil((Date.parse(row.starts_at) - Date.now()) / 86400000));
  return {
    ...session, id: row.id, room: row.room ?? '', dueDate: session.date, priority: 'High',
    timeAndPlace: [row.room, session.time].filter(Boolean).join(' • '),
    countdown: days > 1 ? 'In ' + days + ' days' : 'Within 24 hours',
    isUrgent: days <= 2, duration: session.duration ?? '60m', coefficient: row.coefficient ?? undefined,
    allowedMaterial: row.allowed_material ?? undefined,
    formatGuidelines: row.format_guidelines, chapters,
  };
}

export function toChapter(row: ChapterRow): ChapterData {
  return {
    id: row.id, number: row.number, title: row.title, description: row.description ?? undefined,
    level: row.level as ChapterData['level'],
    difficulty: row.difficulty === 'hard' ? 'Hard' : row.difficulty === 'medium' ? 'Medium' : row.difficulty === 'easy' ? 'Easy' : undefined,
    estimatedHours: row.estimated_hours ?? undefined, lastStudied: row.last_studied_at ?? undefined,
  };
}

export function toSubject(row: SubjectRow): SubjectData {
  return {
    id: row.id, name: row.name, color: row.color, code: row.code ?? undefined,
    professor: row.professor ?? undefined, coefficient: row.coefficient ?? undefined,
    chapters: [],
  };
}

export async function getTask(client: Client, id: string, subjects: SubjectRow[]) {
  const [task, subtasks] = await Promise.all([
    client.from('tasks').select('*').eq('id', id).single(),
    client.from('subtasks').select('*').eq('task_id', id).order('position'),
  ]);
  const row = check(task);
  if (!row) throw new Error('That task is no longer available.');
  return toTask(row, subjects, check(subtasks) ?? []);
}

export async function saveTask(client: Client, task: TaskData): Promise<string> {
  const result = check(await client.rpc('save_task', {
    p_subject_id: task.subjectId ?? null, p_title: task.title, p_due_date: task.dueDate,
    p_priority: task.priority.toLowerCase(), p_description: task.description || undefined,
    p_task_id: task.id, p_subtasks: (task.subtasks ?? []).map((step) => ({
      ...(step.id ? { id: step.id } : {}), text: step.text, completed: step.completed,
    })),
  }));
  if (!result) throw new Error('That task is no longer available.');
  return String(result);
}

export async function setTaskCompleted(client: Client, id: string, completed: boolean) {
  const result = check(await client.from('tasks').update({ completed }).eq('id', id).select('id').maybeSingle());
  if (!result) throw new Error('That task is no longer available.');
}

function isMissingSchemaObjectError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === 'PGRST205' || error.code === 'PGRST204' || error.code === 'PGRST202' || error.code === '42P01' || error.code === '42703') {
    return true;
  }
  const msg = (error.message ?? '').toLowerCase();
  return msg.includes('schema cache') || msg.includes('does not exist');
}

export type SaveSessionNotesResult =
  | { status: 'saved'; notes: string[]; notesVersion: number }
  | { status: 'conflict'; notes: string[]; notesVersion: number };

function parseStringNotes(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : fallback;
}

export async function saveSessionNotes(
  client: Client,
  eventId: string,
  notes: readonly string[],
  expectedVersion: number,
): Promise<SaveSessionNotesResult> {
  const normalized = normalizeSessionNotes(notes);
  const safeVersion = Number.isInteger(expectedVersion) && expectedVersion >= 0 ? expectedVersion : 0;
  const res = await client.rpc('save_session_notes', {
    p_event_id: eventId,
    p_notes: normalized,
    p_expected_version: safeVersion,
  });
  if (isMissingSchemaObjectError(res.error)) {
    throw new Error('Session notes require applying the latest Supabase migration to save safely.');
  }
  const payload = check(res) as {
    status?: unknown;
    notes?: unknown;
    notesVersion?: unknown;
  } | null;
  if (!payload || payload.status === 'not_found') {
    throw new Error('That session is no longer available.');
  }
  const serverNotes = parseStringNotes(payload.notes, normalized);
  const serverVersion =
    typeof payload.notesVersion === 'number' && Number.isInteger(payload.notesVersion) && payload.notesVersion >= 0
      ? payload.notesVersion
      : safeVersion + 1;
  if (payload.status === 'conflict') {
    return { status: 'conflict', notes: serverNotes, notesVersion: serverVersion };
  }
  if (payload.status !== 'saved') {
    throw new Error('Could not save session notes. Please try again.');
  }
  return { status: 'saved', notes: serverNotes, notesVersion: serverVersion };
}

export async function readExamAttachedFiles(client: Client, eventId: string): Promise<SessionAttachedFile[]> {
  const [linksRes, directDocsRes] = await Promise.all([
    client.from('exam_chapters').select('chapter_id').eq('exam_id', eventId),
    client
      .from('event_library_documents')
      .select('document_id,title,file_name,storage_path,mime_type,size_bytes')
      .eq('event_id', eventId)
      .order('title')
      .order('document_id'),
  ]);
  const links = check(linksRes) ?? [];
  const chapterIds = links.map((link) => link.chapter_id);
  const [chaptersRes, chapterDocsRes] = chapterIds.length
    ? await Promise.all([
        client.from('chapters').select('id,title').in('id', chapterIds),
        client
          .from('chapter_library_documents')
          .select('chapter_id,document_id,title,file_name,storage_path,mime_type,size_bytes')
          .in('chapter_id', chapterIds)
          .order('title')
          .order('document_id'),
      ])
    : [{ data: [], error: null }, { data: [], error: null }];
  const chapterTitles = new Map((check(chaptersRes) ?? []).map((c) => [c.id, c.title]));
  const directDocs = isMissingSchemaObjectError(directDocsRes.error) ? [] : (check(directDocsRes) ?? []);
  const chapterDocs = isMissingSchemaObjectError(chapterDocsRes.error) ? [] : (check(chapterDocsRes) ?? []);
  return mergeExamAttachedFiles(directDocs, chapterDocs, chapterTitles);
}

export async function getExam(client: Client, row: DashboardEventRow, subjects: SubjectRow[], zone: string) {
  const [linksRes, directDocsRes] = await Promise.all([
    client.from('exam_chapters').select('chapter_id').eq('exam_id', row.id),
    client
      .from('event_library_documents')
      .select('document_id,title,file_name,storage_path,mime_type,size_bytes')
      .eq('event_id', row.id)
      .order('title')
      .order('document_id'),
  ]);
  const links = check(linksRes) ?? [];
  const chapterIds = links.map((link) => link.chapter_id);
  const [chaptersRes, chapterDocsRes] = chapterIds.length
    ? await Promise.all([
        client.from('chapters').select('*').in('id', chapterIds).order('number'),
        client
          .from('chapter_library_documents')
          .select('chapter_id,document_id,title,file_name,storage_path,mime_type,size_bytes')
          .in('chapter_id', chapterIds)
          .order('title')
          .order('document_id'),
      ])
    : [{ data: [], error: null }, { data: [], error: null }];
  const chapters = check(chaptersRes) ?? [];
  const directDocs = isMissingSchemaObjectError(directDocsRes.error) ? [] : (check(directDocsRes) ?? []);
  const chapterDocs = isMissingSchemaObjectError(chapterDocsRes.error) ? [] : (check(chapterDocsRes) ?? []);
  const chapterTitles = new Map(chapters.map((c) => [c.id, c.title]));

  const attachedFiles = mergeExamAttachedFiles(directDocs, chapterDocs, chapterTitles);
  const exam = toExam(row, subjects, zone, chapters.map(toChapter));
  return {
    ...exam,
    attachedFiles,
    filesCount: attachedFiles.length,
  };
}

export async function loadDashboard(client: Client, subjects: SubjectRow[], zone: string) {
  const [tasks, calendar] = await Promise.all([client.rpc('get_task_dashboard'), client.rpc('get_calendar_dashboard')]);
  const taskData = check(tasks) as unknown as { workspaceDate: string; pendingCount: number; completedCount: number; todayTasks: TaskRow[] };
  const calendarData = check(calendar) as unknown as { todayClasses: DashboardEventRow[]; upcomingExams: DashboardEventRow[] };
  return {
    date: taskData.workspaceDate, pending: taskData.pendingCount, completed: taskData.completedCount,
    tasks: taskData.todayTasks.map((row) => toTask(row, subjects)),
    classes: calendarData.todayClasses.map((row) => toSession(row, subjects, zone)),
    exams: calendarData.upcomingExams.map((row) => toExam(row, subjects, zone)),
  };
}

export type DashboardData = Awaited<ReturnType<typeof loadDashboard>>;

export interface TaskPageData {
  items: TaskRow[];
  nextCursor: { dueDate: string; id: string } | null;
  workspaceDate: string;
  pendingCount: number;
  completedCount: number;
  filter: 'pending' | 'completed' | 'all';
}

export async function loadTasksPage(
  client: Client,
  filter: 'pending' | 'completed' | 'all',
  cursor?: TaskPageData['nextCursor'],
): Promise<TaskPageData> {
  const page = check(await client.rpc('list_tasks', {
    p_completed: filter === 'all' ? undefined : filter === 'completed',
    p_after_due_date: cursor?.dueDate,
    p_after_id: cursor?.id,
  })) as unknown as Omit<TaskPageData, 'filter'>;
  return { ...page, filter };
}

export async function getCalendarEvents(client: Client, from: string, through: string) {
  const rows: EventRow[] = [];
  const size = 500;
  for (let offset = 0; ; offset += size) {
    const page = check(await client.rpc('list_calendar_events', { p_from: from, p_through: through })
      .order('starts_at').order('id').range(offset, offset + size - 1)) ?? [];
    rows.push(...page);
    if (page.length < size) return rows;
  }
}
