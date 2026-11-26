import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Tables } from '@backend/database.types';
import type { ChapterData, ExamData, SessionData, SubjectData, TaskData } from '@/types';
import { instantDate, printTime } from './dates';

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

export function toSession(row: EventRow, subjects: SubjectRow[], zone: string): SessionData {
  const subject = subjectFor(subjects, row.subject_id);
  const now = Date.now();
  return {
    id: row.id, subjectId: row.subject_id, title: row.title,
    subject: subject?.name ?? 'Subject', subjectColor: subject?.color,
    startsAt: row.starts_at, endsAt: row.ends_at, timeZone: row.time_zone, attended: row.attended,
    date: instantDate(row.starts_at, zone), time: printTime(row.starts_at, zone) + ' – ' + printTime(row.ends_at, zone),
    room: row.room ?? undefined, professor: row.professor ?? undefined,
    description: row.description ?? undefined, type: row.kind,
    status: Date.parse(row.ends_at) <= now ? 'past' : Date.parse(row.starts_at) <= now ? 'current' : 'upcoming',
  };
}

export function toExam(row: EventRow, subjects: SubjectRow[], zone: string, chapters: ChapterData[] = []): ExamData {
  const session = toSession(row, subjects, zone);
  const minutes = Math.round((Date.parse(row.ends_at) - Date.parse(row.starts_at)) / 60000);
  const days = Math.max(0, Math.ceil((Date.parse(row.starts_at) - Date.now()) / 86400000));
  return {
    ...session, id: row.id, room: row.room ?? '', dueDate: session.date, priority: 'High',
    timeAndPlace: [row.room, session.time].filter(Boolean).join(' • '),
    countdown: days > 1 ? 'In ' + days + ' days' : 'Within 24 hours',
    isUrgent: days <= 2, duration: minutes + ' min', coefficient: row.coefficient ?? undefined,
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

export async function saveTask(client: Client, task: TaskData) {
  const result = check(await client.rpc('save_task', {
    p_subject_id: task.subjectId ?? null, p_title: task.title, p_due_date: task.dueDate,
    p_priority: task.priority.toLowerCase(), p_description: task.description || undefined,
    p_task_id: task.id, p_subtasks: (task.subtasks ?? []).map((step) => ({
      ...(step.id ? { id: step.id } : {}), text: step.text, completed: step.completed,
    })),
  }));
  if (!result) throw new Error('That task is no longer available.');
}

export async function setTaskCompleted(client: Client, id: string, completed: boolean) {
  const result = check(await client.from('tasks').update({ completed }).eq('id', id).select('id').maybeSingle());
  if (!result) throw new Error('That task is no longer available.');
}

export async function getExam(client: Client, row: EventRow, subjects: SubjectRow[], zone: string) {
  const links = check(await client.from('exam_chapters').select('chapter_id').eq('exam_id', row.id)) ?? [];
  const chapters = links.length
    ? check(await client.from('chapters').select('*').in('id', links.map((link) => link.chapter_id)).order('number')) ?? []
    : [];
  return toExam(row, subjects, zone, chapters.map(toChapter));
}

export async function loadDashboard(client: Client, subjects: SubjectRow[], zone: string) {
  const [tasks, calendar] = await Promise.all([client.rpc('get_task_dashboard'), client.rpc('get_calendar_dashboard')]);
  const taskData = check(tasks) as unknown as { workspaceDate: string; pendingCount: number; completedCount: number; todayTasks: TaskRow[] };
  const calendarData = check(calendar) as unknown as { todayClasses: EventRow[]; upcomingExams: EventRow[] };
  return {
    date: taskData.workspaceDate, pending: taskData.pendingCount, completed: taskData.completedCount,
    tasks: taskData.todayTasks.map((row) => toTask(row, subjects)),
    classes: calendarData.todayClasses.map((row) => toSession(row, subjects, zone)),
    exams: calendarData.upcomingExams.map((row) => toExam(row, subjects, zone)),
  };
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
