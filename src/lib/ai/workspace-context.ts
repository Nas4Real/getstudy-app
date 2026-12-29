import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@backend/database.types';
import {
  buildDraftActionProposalFromPrompt,
  extractExplicitMentionedSubjectName,
  localWallClockToUtcIso,
  todayDateInTimeZone,
  validateProposalInput,
} from './account-proposals.ts';
import type { ResolvedTutorLanguage, WorkspaceReadKind } from './chat-intent-router.ts';
import type { AskResult, WorkspaceSnapshotItem } from '../workspace/assistant.ts';

type Client = SupabaseClient<Database>;

const SCHEDULE_CUE_RE =
  /\b(?:schedule|timetable|calendar|exam|exams|ds|midterm|class|classes|session|sessions|agenda|emploi\s+du\s+temps|calendrier|examen|examens|cours\s+(?:aujourd'?hui|demain|cette\s+semaine)|seance|seances|جدول|امتحان|امتحانات|حصة|حصص)\b/iu;
const TASK_CUE_RE =
  /\b(?:task|tasks|todo|todos|assignment|assignments|homework|deadline|deadlines|due|overdue|tache|taches|devoir|devoirs|a\s+faire|retard|مهمة|مهام|واجب|واجبات)\b/iu;

function foldLatinForMatch(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function formatShortDateTime(iso: string, language: ResolvedTutorLanguage, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16);
  const locale = language === 'fr' ? 'fr-FR' : language === 'ar' ? 'ar-TN' : 'en-US';
  try {
    return date.toLocaleString(locale, {
      timeZone,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return date.toLocaleString(locale, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
}

function localizedSnapshotHeader(
  kind: 'schedule' | 'tasks' | 'mixed',
  count: number,
  language: ResolvedTutorLanguage,
): { title: string; summary: string } {
  if (language === 'fr') {
    if (kind === 'schedule') {
      return {
        title: 'Emploi du temps à venir',
        summary:
          count === 0
            ? 'Aucune séance ni examen prévu sur les 14 prochains jours.'
            : `${count} séance${count > 1 ? 's' : ''} et examen${count > 1 ? 's' : ''} à venir (14 prochains jours).`,
      };
    }
    if (kind === 'tasks') {
      return {
        title: 'Tâches en cours',
        summary:
          count === 0
            ? 'Aucune tâche en attente pour le moment.'
            : `${count} tâche${count > 1 ? 's' : ''} en attente classée${count > 1 ? 's' : ''} par échéance.`,
      };
    }
    return {
      title: 'Aperçu de ton planning',
      summary:
        count === 0
          ? 'Ton planning est libre : aucune tâche ni séance imminente.'
          : `${count} élément${count > 1 ? 's' : ''} à venir dans ton espace.`,
    };
  }
  if (language === 'ar') {
    if (kind === 'schedule') {
      return {
        title: 'الجدول والامتحانات القادمة',
        summary: count === 0 ? 'لا توجد حصص أو امتحانات خلال الأيام الـ 14 القادمة.' : `${count} مواعيد قادمة خلال الأيام الـ 14 القادمة.`,
      };
    }
    if (kind === 'tasks') {
      return {
        title: 'المهام القادمة',
        summary: count === 0 ? 'لا توجد مهام معلّقة حالياً.' : `${count} مهام معلّقة مرتبة حسب الموعد.`,
      };
    }
    return {
      title: 'ملخص مساحة الدراسة',
      summary: count === 0 ? 'لا توجد مهام أو حصص قريبة حالياً.' : `${count} عناصر قادمة في مساحتك الدراسية.`,
    };
  }
  if (kind === 'schedule') {
    return {
      title: 'Upcoming schedule',
      summary:
        count === 0
          ? 'No classes, revision sessions, or exams scheduled in the next 14 days.'
          : `${count} upcoming session${count > 1 ? 's' : ''} and exam${count > 1 ? 's' : ''} in the next 14 days.`,
    };
  }
  if (kind === 'tasks') {
    return {
      title: 'Pending tasks',
      summary:
        count === 0
          ? 'You have no pending tasks right now.'
          : `${count} pending task${count > 1 ? 's' : ''} ordered by due date.`,
    };
  }
  return {
    title: 'Workspace overview',
    summary:
      count === 0
        ? 'Your schedule is clear with no pending tasks or upcoming sessions.'
        : `${count} upcoming item${count > 1 ? 's' : ''} across your tasks and calendar.`,
  };
}

/**
 * Owner-RLS live read of upcoming schedule and/or pending tasks for `workspace_read` chat intents.
 * Zero LLM spend, strictly scoped to the authenticated user's Supabase client.
 */
export async function loadWorkspaceReadSnapshot(
  client: Client,
  question: string,
  language: ResolvedTutorLanguage,
  options: { readonly readKind?: WorkspaceReadKind; readonly timeZone?: string } = {},
): Promise<Extract<AskResult, { status: 'workspace_snapshot' }>> {
  const folded = foldLatinForMatch(question);
  const wantsExamsOnly = options.readKind === 'exams';
  const kind: 'schedule' | 'tasks' | 'mixed' =
    options.readKind === 'exams' || options.readKind === 'schedule'
      ? 'schedule'
      : options.readKind === 'tasks'
        ? 'tasks'
        : (() => {
            const wantsSchedule = SCHEDULE_CUE_RE.test(folded) || SCHEDULE_CUE_RE.test(question);
            const wantsTasks = TASK_CUE_RE.test(folded) || TASK_CUE_RE.test(question);
            return wantsSchedule && !wantsTasks ? 'schedule' : wantsTasks && !wantsSchedule ? 'tasks' : 'mixed';
          })();

  const tz = options.timeZone?.trim() || 'UTC';
  const todayIso = todayDateInTimeZone(tz);
  let startOfTodayIso: string;
  try {
    startOfTodayIso = localWallClockToUtcIso(todayIso, '00:00', tz);
  } catch {
    startOfTodayIso = `${todayIso}T00:00:00Z`;
  }
  const asksSpecificallyForNext =
    /\b(?:next|upcoming|prochains?|prochaines?|suivants?|suivantes?|jeya)\b/i.test(folded) ||
    /(?:القادمة|القادم|التالية|التالي)/u.test(question);
  const eventsStartIso = asksSpecificallyForNext ? new Date().toISOString() : startOfTodayIso;
  const horizonMs = Date.parse(startOfTodayIso) + (wantsExamsOnly ? 30 : 14) * 24 * 60 * 60 * 1000;
  const horizonIso = new Date(horizonMs).toISOString();

  const eventsQuery = (() => {
    let q = client
      .from('calendar_events')
      .select('id,title,kind,starts_at,room,subject_id')
      .gte('starts_at', eventsStartIso)
      .lte('starts_at', horizonIso)
      .order('starts_at', { ascending: true })
      .limit(8);
    if (wantsExamsOnly) q = q.eq('kind', 'exam');
    return q;
  })();

  const [subjectsRes, tasksRes, eventsRes] = await Promise.all([
    client.from('subjects').select('id,name'),
    kind === 'schedule'
      ? Promise.resolve({ data: [] as Array<{ id: string; title: string; due_date: string | null; priority: string; subject_id: string | null }> })
      : client
          .from('tasks')
          .select('id,title,due_date,priority,subject_id')
          .eq('completed', false)
          .order('due_date', { ascending: true, nullsFirst: false })
          .limit(8),
    kind === 'tasks'
      ? Promise.resolve({ data: [] as Array<{ id: string; title: string; kind: string; starts_at: string; room: string | null; subject_id: string | null }> })
      : eventsQuery,
  ]);

  const subjectMap = new Map<string, string>(
    (subjectsRes.data ?? []).map((s) => [String(s.id), String(s.name)]),
  );
  const items: WorkspaceSnapshotItem[] = [];

  for (const ev of eventsRes.data ?? []) {
    const subjectName = ev.subject_id ? subjectMap.get(String(ev.subject_id)) ?? null : null;
    items.push({
      id: `event:${ev.id}`,
      title: String(ev.title),
      subtitle: [subjectName, ev.room ? String(ev.room) : null].filter(Boolean).join(' · ') || null,
      meta: formatShortDateTime(String(ev.starts_at), language, tz),
      badge: ev.kind === 'exam' ? 'Exam' : ev.kind === 'revision' ? 'Revision' : 'Class',
    });
  }

  for (const t of tasksRes.data ?? []) {
    const subjectName = t.subject_id ? subjectMap.get(String(t.subject_id)) ?? null : null;
    const due = t.due_date ? String(t.due_date) : null;
    const isOverdue = Boolean(due && due < todayIso);
    items.push({
      id: `task:${t.id}`,
      title: String(t.title),
      subtitle: subjectName,
      meta: due ? (isOverdue ? `Overdue · ${due}` : `Due ${due}`) : 'No due date',
      badge: t.priority === 'high' ? 'High' : t.priority === 'low' ? 'Low' : 'Task',
    });
  }

  const header = localizedSnapshotHeader(kind, items.length, language);
  return {
    status: 'workspace_snapshot',
    kind,
    title: header.title,
    summary: header.summary,
    items: items.slice(0, 12),
    detectedLanguage: language,
  };
}

/**
 * Compact (<= 550 chars) read-only snapshot of upcoming exams and urgent tasks so course tutoring
 * knows exam proximity without bloating the prompt budget.
 */
export async function buildCompactWorkspaceContextJson(client: Client): Promise<string | null> {
  try {
    const now = new Date();
    const horizon = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
    const [examsRes, tasksRes] = await Promise.all([
      client
        .from('calendar_events')
        .select('title,starts_at')
        .eq('kind', 'exam')
        .gte('starts_at', now.toISOString())
        .lte('starts_at', horizon.toISOString())
        .order('starts_at', { ascending: true })
        .limit(3),
      client
        .from('tasks')
        .select('title,due_date,priority')
        .eq('completed', false)
        .order('due_date', { ascending: true, nullsFirst: false })
        .limit(3),
    ]);
    const exams = (examsRes.data ?? []).map((e) => ({
      title: String(e.title).slice(0, 60),
      date: String(e.starts_at).slice(0, 10),
    }));
    const tasks = (tasksRes.data ?? []).map((t) => ({
      title: String(t.title).slice(0, 60),
      due: t.due_date ? String(t.due_date) : null,
      priority: String(t.priority),
    }));
    if (exams.length === 0 && tasks.length === 0) return null;
    // Structured size bounding: drop least-urgent items cleanly before serialization
    // so output is ALWAYS valid JSON <= 550 chars (never sliced mid-string).
    while (exams.length > 0 || tasks.length > 0) {
      const candidate = JSON.stringify({ upcomingExams: exams, pendingTasks: tasks });
      if (candidate.length <= 550) return candidate;
      if (tasks.length > 0) {
        tasks.pop();
      } else {
        exams.pop();
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Drafts a server-validated, owner-RLS PENDING action proposal directly from a natural-language
 * chat prompt. Never mutates tasks, calendar_events, or flashcards until the user explicitly confirms.
 */
export async function tryDraftChatActionProposal(input: {
  readonly client: Client;
  readonly userId: string;
  readonly question: string;
  readonly timeZone?: string;
  readonly idempotencyKey?: string | null;
  readonly language: ResolvedTutorLanguage;
}): Promise<Extract<AskResult, { status: 'action_proposal' }> | null> {
  try {
    const [{ data: subjectsData }, { data: profileData }] = await Promise.all([
      input.client.from('subjects').select('id,name').order('name', { ascending: true }),
      input.client.from('profiles').select('time_zone').eq('id', input.userId).maybeSingle(),
    ]);
    const subjects = (subjectsData ?? []).map((s) => ({ id: String(s.id), name: String(s.name) }));
    const profileTz = typeof profileData?.time_zone === 'string' ? profileData.time_zone.trim() : '';
    const requestedTz = input.timeZone?.trim() || '';
    const timeZone = profileTz || requestedTz || 'UTC';
    const todayDate = todayDateInTimeZone(timeZone);
    const draft = buildDraftActionProposalFromPrompt(input.question, {
      subjects,
      todayDate,
      timeZone,
    });
    let effectiveDraft = draft;
    let customSummary: string | null = null;

    // If the student tried to schedule an exam/session/chapter for a named subject that doesn't exist yet (e.g. "Maths"),
    // propose creating that subject first and attach followUpPrompt so confirming it automatically drafts the original request!
    let followUpPrompt: string | undefined;
    if (!effectiveDraft) {
      const missingSubjectName = extractExplicitMentionedSubjectName(input.question);
      if (missingSubjectName) {
        effectiveDraft = {
          actionKind: 'create_subject',
          payload: {
            name: missingSubjectName.slice(0, 120),
            coefficient: 3,
            color: '#3B82F6',
            professor: null,
          },
          summary: `Create subject: ${missingSubjectName}`.slice(0, 200),
          warnings: [],
        };
        followUpPrompt = input.question;
        customSummary =
          input.language === 'fr'
            ? `Tu n’as pas encore la matière « ${missingSubjectName} » dans ton espace. Confirme ci-dessous pour la créer — je préparerai ensuite automatiquement ta demande.`
            : input.language === 'ar'
              ? `لا توجد مادة «${missingSubjectName}» في مساحتك بعد. أكّد أدناه لإنشائها وسأكمل طلبك تلقائياً بعدها.`
              : `You don’t have a "${missingSubjectName}" subject yet. Confirm below to create it — I’ll automatically draft your original request right after.`;
      }
    }
    if (!effectiveDraft) return null;

    const safeClientReqId = input.idempotencyKey
      ? `chat-${input.idempotencyKey}`.slice(0, 128)
      : `chat-${randomUUID()}`;
    const validated = validateProposalInput({
      actionKind: effectiveDraft.actionKind,
      payload: effectiveDraft.payload,
      summary: effectiveDraft.summary,
      clientRequestId: safeClientReqId,
    });

    const { data, error } = await input.client.rpc('create_ai_action_proposal', {
      p_action_kind: validated.actionKind,
      p_payload: validated.payload as unknown as Json,
      p_summary: validated.summary,
      p_client_request_id: validated.clientRequestId,
    });
    if (error || !data || typeof data !== 'object') return null;
    const record = data as Record<string, unknown>;
    if (typeof record.error === 'string' || record.payloadSha256 !== validated.payloadSha256) {
      return null;
    }

    return {
      status: 'action_proposal',
      summary: customSummary ?? validated.summary,
      proposal: {
        proposalId: String(record.proposalId),
        actionKind: String(record.actionKind),
        status: String(record.status),
        payload: (record.payload as Record<string, unknown>) ?? (validated.payload as unknown as Record<string, unknown>),
        payloadSha256: String(record.payloadSha256),
        expiresAt: String(record.expiresAt),
        createdAt: String(record.createdAt),
      },
      ...(followUpPrompt ? { followUpPrompt } : {}),
      detectedLanguage: input.language,
    };
  } catch {
    return null;
  }
}
