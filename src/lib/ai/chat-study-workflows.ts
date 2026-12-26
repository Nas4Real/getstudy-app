import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@backend/database.types';
import {
  localWallClockToUtcIso,
  todayDateInTimeZone,
  validateProposalInput,
} from './account-proposals.ts';
import type { ChatWorkflowKind, ResolvedTutorLanguage } from './chat-intent-router.ts';
import { extractCandidateSubjectsFromTimetable } from './student-context-detector.ts';
import type {
  AskResult,
  InlineActionProposal,
  PracticeDrillQuestion,
} from '../workspace/assistant.ts';

type Client = SupabaseClient<Database>;

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function foldText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function addDays(yyyyMmDd: string, days: number): string {
  const [y, m, d] = yyyyMmDd.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + days));
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function isoToLocalDate(iso: string, timeZone: string): string {
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return iso.slice(0, 10);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(dt);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback below
  }
  return iso.slice(0, 10);
}

function daysBetween(a: string, b: string): number {
  const [ya, ma, da] = a.split('-').map(Number);
  const [yb, mb, db] = b.split('-').map(Number);
  const ta = Date.UTC(ya!, ma! - 1, da!);
  const tb = Date.UTC(yb!, mb! - 1, db!);
  return Math.round((tb - ta) / (24 * 60 * 60 * 1000));
}

function clampDate(date: string, maxDate: string): string {
  return date <= maxDate ? date : maxDate;
}

function shortIdemPrefix(idempotencyKey: string | null | undefined, fallbackSeed: string): string {
  const raw = idempotencyKey?.trim() || fallbackSeed;
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
}

function toInlineProposal(record: Record<string, unknown>, fallbackSummary: string): InlineActionProposal {
  return {
    proposalId: String(record.proposalId),
    actionKind: String(record.actionKind),
    status: String(record.status ?? 'pending'),
    summary: typeof record.summary === 'string' ? record.summary : fallbackSummary,
    payload: (record.payload as Record<string, unknown>) ?? {},
    payloadSha256: String(record.payloadSha256),
    expiresAt: String(record.expiresAt),
    createdAt: String(record.createdAt),
  };
}

interface ValidatedBatchItem {
  readonly actionKind: string;
  readonly clientRequestId: string;
  readonly summary: string;
  readonly payload: unknown;
  readonly label: string;
}

async function submitProposalsBatch(
  client: Client,
  batchKey: string,
  items: readonly ValidatedBatchItem[],
): Promise<{
  readonly proposals: InlineActionProposal[];
  readonly warnings: string[];
  readonly lastError: string | null;
}> {
  if (items.length === 0) {
    return { proposals: [], warnings: [], lastError: null };
  }

  const batchItemsJson = items.map((item) => ({
    actionKind: item.actionKind,
    payload: item.payload,
    summary: item.summary,
    clientRequestId: item.clientRequestId,
  }));

  const batchRes = await client.rpc('create_ai_action_proposals_batch', {
    p_batch_idempotency_key: batchKey.slice(0, 110),
    p_items: batchItemsJson as unknown as Json,
  });

  // Graceful fallback only if rolling upgrade / unit mock does not expose create_ai_action_proposals_batch yet.
  const isMissingBatchRpc =
    Boolean(batchRes.error) &&
    /create_ai_action_proposals_batch|not found|PGRST202/i.test(String(batchRes.error?.message ?? ''));

  if (!isMissingBatchRpc) {
    const rec = (batchRes.data && typeof batchRes.data === 'object' ? batchRes.data : null) as
      | Record<string, unknown>
      | null;
    if (!batchRes.error && rec && Array.isArray(rec.proposals)) {
      const proposals = rec.proposals
        .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === 'object'))
        .map((p, idx) => toInlineProposal(p, items[idx]?.summary ?? 'Action proposal'));
      return { proposals, warnings: [], lastError: null };
    }
    const errCode = String(rec?.error ?? batchRes.error?.message ?? 'proposal_failed');
    return { proposals: [], warnings: [errCode], lastError: errCode };
  }

  const proposals: InlineActionProposal[] = [];
  const warnings: string[] = [];
  let lastError: string | null = null;
  for (const item of items) {
    const { data, error } = await client.rpc('create_ai_action_proposal', {
      p_action_kind: item.actionKind,
      p_payload: item.payload as unknown as Json,
      p_summary: item.summary,
      p_client_request_id: item.clientRequestId,
    });
    const record = (data && typeof data === 'object' ? data : null) as Record<string, unknown> | null;
    if (!error && record && typeof record.error !== 'string') {
      proposals.push(toInlineProposal(record, item.summary));
    } else {
      const errCode = String(record?.error ?? 'proposal_failed');
      lastError ??= errCode;
      warnings.push(`${item.label}: ${errCode}`);
    }
  }
  return { proposals, warnings, lastError };
}

function localizedBlockedMessage(errorCode: string, language: ResolvedTutorLanguage): string {
  if (errorCode === 'too_many_pending_proposals') {
    if (language === 'fr') return 'Tu as déjà 25 actions en attente de confirmation. Confirme ou annule quelques propositions en attente dans le chat avant d’en générer d’autres.';
    if (language === 'ar') return 'لديك بالفعل 25 إجراءً بانتظار التأكيد. يرجى تأكيد أو إلغاء بعض المقترحات المعلقة في المحادثة قبل إنشاء المزيد.';
    return 'You already have 25 pending action proposals. Confirm or cancel a few pending proposals in chat before drafting more.';
  }
  if (errorCode === 'account_ai_paused' || errorCode === 'global_ai_disabled') {
    if (language === 'fr') return 'Les actions IA sont actuellement en pause pour ce compte.';
    if (language === 'ar') return 'إجراءات المساعد الذكي متوقفة مؤقتاً لهذا الحساب.';
    return 'AI actions are currently paused for this account.';
  }
  if (language === 'fr') return 'Impossible de préparer ces propositions pour le moment. Réessaie dans un instant.';
  if (language === 'ar') return 'تعذر إعداد هذه المقترحات حالياً. حاول مرة أخرى بعد لحظة.';
  return 'Could not draft those proposals right now. Please try again shortly.';
}

const IANA_TZ_RE = /^(?:UTC|Etc\/GMT(?:[+-]\d{1,2})?|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/;

function isValidTimeZone(tz: string): boolean {
  if (!IANA_TZ_RE.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

async function resolveTimeZone(client: Client, userId: string, requestedTz?: string): Promise<string> {
  const { data } = await client.from('profiles').select('time_zone').eq('id', userId).maybeSingle();
  const profileTz = typeof data?.time_zone === 'string' ? data.time_zone.trim() : '';
  if (profileTz && isValidTimeZone(profileTz)) {
    return profileTz;
  }
  const clientTz = requestedTz?.trim() ?? '';
  return clientTz && isValidTimeZone(clientTz) ? clientTz : 'UTC';
}

function extractTopicFromQuestion(question: string): string {
  // Handle compound prompts like "I am a 2nd year engineering student, quiz me on Fourier Series"
  const afterCue = question.match(
    /(?:quiz\s+me|test\s+me|practice\s+drill|(?:fais-moi|donne-moi|je\s+veux|lance)\s+un\s+quiz|teste-moi|interroge-moi|اختبرني|flashcards?|cartes?|fiches?|بطاقات(?:\s+تعليمية)?)\s+(?:on|about|for|from|sur|pour|de|du|des|حول|عن|في)\s+(.+)$/iu,
  );
  if (afterCue?.[1]) {
    return afterCue[1].replace(/[?!.؟]+$/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  const cleaned = question
    .replace(
      /^(?:create|make|generate|draft|build|give\s+me|add|cr[eé]e[rz]?|fais(?:-moi)?|g[eé]n[eè]re[rz]?|ajoute[rz]?|donne(?:-moi)?|quiz\s+me|test\s+me|practice\s+drill|teste-moi|interroge-moi|أنشئ|انشئ|اصنع|أضف|اضف|أعطني|اعطني|اختبرني)\s*/iu,
      '',
    )
    .replace(
      /^(?:[2-9]\s+)?(?:flashcards?|des\s+flashcards?|des\s+cartes|des\s+fiches|plusieurs\s+(?:flashcards?|cartes)|a\s+quiz|un\s+quiz|بطاقات(?:\s+تعليمية)?)\s*/iu,
      '',
    )
    .replace(/^(?:on|about|for|from|sur|pour|de|du|des|حول|عن|في)\s+/iu, '')
    .replace(/[?!.؟]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 120);
}

function extractRequestedCardCount(question: string): number {
  const m = question.match(/\b([1-5])\s*(?:flashcards?|cartes?|fiches?|بطاقات)/i);
  if (m) return Math.min(5, Math.max(1, Number(m[1])));
  return 3;
}

const CANDIDATE_TIME_WINDOWS: ReadonlyArray<{ start: string; end: string }> = [
  { start: '09:00', end: '10:30' },
  { start: '11:00', end: '12:30' },
  { start: '14:00', end: '15:30' },
  { start: '16:30', end: '18:00' },
  { start: '19:00', end: '20:30' },
];

export interface RunChatWorkflowInput {
  readonly client: Client;
  readonly userId: string;
  readonly workflow: ChatWorkflowKind;
  readonly question: string;
  readonly language: ResolvedTutorLanguage;
  readonly timeZone?: string;
  readonly idempotencyKey?: string | null;
  readonly explicitTaskId?: string | null;
  readonly explicitSubjectId?: string | null;
  readonly explicitTopic?: string | null;
}

export async function runChatStudyWorkflow(
  input: RunChatWorkflowInput,
): Promise<AskResult> {
  const { client, userId, workflow, question, language } = input;
  const timeZone = await resolveTimeZone(client, userId, input.timeZone);
  const today = todayDateInTimeZone(timeZone);
  const idem = shortIdemPrefix(input.idempotencyKey, `${workflow}:${randomUUID()}`);

  // 1. Decompose an existing pending task into concrete dated subtasks
  if (workflow === 'decompose_task') {
    let targetTask: { id: string; title: string; due_date: string | null; subject_id: string | null } | null = null;
    const { data: pendingTasks } = await client
      .from('tasks')
      .select('id,title,due_date,subject_id')
      .eq('completed', false)
      .order('due_date', { ascending: true, nullsFirst: false })
      .limit(25);
    const list = pendingTasks ?? [];

    if (input.explicitTaskId && UUID_RE.test(input.explicitTaskId)) {
      targetTask = list.find((t) => t.id === input.explicitTaskId) ?? null;
      if (!targetTask) {
        const { data: single } = await client
          .from('tasks')
          .select('id,title,due_date,subject_id')
          .eq('id', input.explicitTaskId)
          .maybeSingle();
        targetTask = single ?? null;
      }
    } else if (list.length === 1) {
      targetTask = list[0]!;
    } else if (list.length > 1) {
      const { data: subjectsData } = await client.from('subjects').select('id,name');
      const subjectById = new Map((subjectsData ?? []).map((s) => [s.id, foldText(s.name)]));
      const qFolded = foldText(question);
      const qTokens = new Set(qFolded.split(/[^a-z0-9\u0600-\u06ff]+/).filter((t) => t.length >= 3));

      const scored = list
        .map((t) => {
          const titleFolded = foldText(t.title);
          const subjFolded = t.subject_id ? subjectById.get(t.subject_id) ?? '' : '';
          let score = 0;
          if (titleFolded.length >= 3 && qFolded.includes(titleFolded)) score += 100;
          for (const tok of titleFolded.split(/[^a-z0-9\u0600-\u06ff]+/)) {
            if (tok.length >= 3 && qTokens.has(tok)) score += 15;
          }
          if (subjFolded.length >= 2 && qFolded.includes(subjFolded)) score += 25;
          return { task: t, score };
        })
        .sort((a, b) => b.score - a.score);

      if (scored[0] && scored[0].score > 0 && (!scored[1] || scored[0].score > scored[1].score)) {
        targetTask = scored[0].task;
      } else {
        const preview = list
          .slice(0, 5)
          .map((t, idx) => `${idx + 1}. ${t.title}${t.due_date ? ` (${t.due_date})` : ''}`)
          .join('\n');
        const reply =
          language === 'fr'
            ? `Quelle tâche veux-tu découper ? Précise son titre parmi tes tâches en cours :\n${preview}`
            : language === 'ar'
              ? `أي مهمة تريد تقسيمها؟ حدد عنوانها من مهامك الحالية:\n${preview}`
              : `Which task would you like to break down? Mention one of your pending tasks:\n${preview}`;
        return { status: 'chat', reply, detectedLanguage: language };
      }
    }

    if (!targetTask) {
      const reply =
        language === 'fr'
          ? 'Tu n’as aucune tâche en attente à découper pour le moment. Crée d’abord une tâche (ex. « Ajoute une tâche : finir TD3 pour demain »).'
          : language === 'ar'
            ? 'لا توجد لديك مهام معلقة لتقسيمها حالياً. أنشئ مهمة أولاً ثم اطلب تقسيمها.'
            : 'You have no pending tasks to break down yet. Create a task first (e.g., “Add a task: Finish TD3 due tomorrow”).';
      return { status: 'chat', reply, detectedLanguage: language };
    }

    const dueBase =
      targetTask.due_date && /^\d{4}-\d{2}-\d{2}$/.test(targetTask.due_date)
        ? targetTask.due_date
        : addDays(today, 3);
    const effectiveDue = dueBase >= today ? dueBase : today;
    const step2Date = clampDate(addDays(today, 1), effectiveDue);
    const subjectId = targetTask.subject_id ?? null;

    const stepLabels =
      language === 'fr'
        ? [
            `Revoir les définitions et formules clés — ${targetTask.title}`,
            `Travailler les exemples et démonstrations — ${targetTask.title}`,
            `Résoudre les exercices d’application — ${targetTask.title}`,
            `Auto-test chronométré et vérification — ${targetTask.title}`,
          ]
        : language === 'ar'
          ? [
              `مراجعة التعاريف والقوانين الأساسية — ${targetTask.title}`,
              `حل الأمثلة والخطوات النموذجية — ${targetTask.title}`,
              `تطبيق التمارين مع التحقق من الشروط — ${targetTask.title}`,
              `اختبار ذاتي سريع ومراجعة الأخطاء — ${targetTask.title}`,
            ]
          : [
              `Review core definitions & key formulas — ${targetTask.title}`,
              `Work through key examples & derivations — ${targetTask.title}`,
              `Solve practice exercises & verify edge cases — ${targetTask.title}`,
              `Timed self-test & error review — ${targetTask.title}`,
            ];

    const subtasks = [
      { title: stepLabels[0]!.slice(0, 200), dueDate: today, subjectId },
      { title: stepLabels[1]!.slice(0, 200), dueDate: step2Date, subjectId },
      { title: stepLabels[2]!.slice(0, 200), dueDate: effectiveDue, subjectId },
      { title: stepLabels[3]!.slice(0, 200), dueDate: effectiveDue, subjectId },
    ];

    const summary =
      language === 'fr'
        ? `Découper « ${targetTask.title} » en 4 étapes`.slice(0, 160)
        : language === 'ar'
          ? `تقسيم «${targetTask.title}» إلى 4 خطوات`.slice(0, 160)
          : `Break down "${targetTask.title}" into 4 study steps`.slice(0, 160);

    const validated = validateProposalInput({
      actionKind: 'decompose_task',
      clientRequestId: `wf-decomp-${idem}`,
      summary,
      payload: { parentTaskId: targetTask.id, subtasks },
    });
    const { data, error } = await client.rpc('create_ai_action_proposal', {
      p_action_kind: validated.actionKind,
      p_payload: validated.payload as unknown as Json,
      p_summary: validated.summary,
      p_client_request_id: validated.clientRequestId,
    });
    const record = (data && typeof data === 'object' ? data : null) as Record<string, unknown> | null;
    if (error || !record || typeof record.error === 'string') {
      return {
        status: 'chat',
        reply: localizedBlockedMessage(String(record?.error ?? ''), language),
        detectedLanguage: language,
      };
    }
    return {
      status: 'action_proposals_batch',
      workflow: 'decompose_task',
      summary,
      proposals: [toInlineProposal(record, summary)],
      detectedLanguage: language,
    };
  }

  // 2. Spaced Exam Revision Plan (real calendar availability + subject-matched exam)
  if (workflow === 'exam_revision_plan') {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const horizonIso = new Date(nowMs + 45 * 24 * 60 * 60 * 1000).toISOString();

    const [{ data: subjectsData }, { data: examsData }] = await Promise.all([
      client.from('subjects').select('id,name').order('name', { ascending: true }),
      client
        .from('calendar_events')
        .select('id,title,starts_at,ends_at,subject_id')
        .eq('kind', 'exam')
        .gte('starts_at', nowIso)
        .lte('starts_at', horizonIso)
        .order('starts_at', { ascending: true })
        .limit(10),
    ]);

    const subjects = subjectsData ?? [];
    if (subjects.length === 0) {
      const reply =
        language === 'fr'
          ? 'Ajoute d’abord au moins une matière pour planifier des séances de révision (ex. « Ajoute la matière Analyse »).'
          : language === 'ar'
            ? 'أضف مادة واحدة على الأقل أولاً لإنشاء خطة مراجعة (مثال: «أضف مادة الرياضيات»).'
            : 'Add at least one subject first so I can schedule revision sessions (e.g., “Add subject Linear Algebra”).';
      return { status: 'chat', reply, detectedLanguage: language };
    }

    const qFolded = foldText(question);
    const matchedSubject =
      (input.explicitSubjectId && UUID_RE.test(input.explicitSubjectId)
        ? subjects.find((s) => s.id === input.explicitSubjectId)
        : null) ??
      [...subjects]
        .sort((a, b) => b.name.length - a.name.length)
        .find((s) => qFolded.includes(foldText(s.name))) ??
      null;

    const exams = examsData ?? [];
    const targetExam =
      (matchedSubject ? exams.find((e) => e.subject_id === matchedSubject.id) : null) ??
      exams.find((e) => foldText(e.title).length >= 3 && qFolded.includes(foldText(e.title))) ??
      exams[0] ??
      null;

    const subjectId = targetExam?.subject_id ?? matchedSubject?.id ?? subjects[0]!.id;
    const subjectName = subjects.find((s) => s.id === subjectId)?.name ?? 'Study';
    const examTitle =
      targetExam?.title ??
      (input.explicitTopic?.trim() || (matchedSubject ? `${matchedSubject.name} Exam` : `${subjectName} Exam`));
    const examStartMs = targetExam?.starts_at
      ? Date.parse(String(targetExam.starts_at))
      : nowMs + 7 * 24 * 60 * 60 * 1000;
    const examDateStr = targetExam?.starts_at
      ? isoToLocalDate(String(targetExam.starts_at), timeZone)
      : addDays(today, 7);

    // Query existing calendar_events over [today, examDate] to avoid scheduling conflicts
    const { data: existingEvents } = await client
      .from('calendar_events')
      .select('starts_at,ends_at')
      .gte('ends_at', nowIso)
      .lte('starts_at', new Date(examStartMs).toISOString())
      .limit(100);
    const busyIntervals: Array<{ start: number; end: number }> = (existingEvents ?? [])
      .map((ev) => ({ start: Date.parse(ev.starts_at), end: Date.parse(ev.ends_at) }))
      .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end));

    const spanDays = Math.max(0, daysBetween(today, examDateStr));
    const preferredOffsets =
      spanDays <= 1
        ? [0, 0, spanDays]
        : spanDays === 2
          ? [0, 1, 2]
          : spanDays <= 4
            ? [1, Math.min(2, spanDays), spanDays]
            : [1, Math.max(2, Math.floor(spanDays / 2)), Math.max(3, spanDays - 1)];

    const blockTitles =
      language === 'fr'
        ? [
            'Séance 1 — Concepts clés & formules',
            'Séance 2 — Exercices guidés & annales',
            'Séance 3 — Simulation chronométrée & pièges',
          ]
        : language === 'ar'
          ? [
              'الحصة 1 — المفاهيم والقوانين الأساسية',
              'الحصة 2 — تمارين موجهة وامتحانات سابقة',
              'الحصة 3 — مراجعة نهائية ومحاكاة للامتحان',
            ]
          : [
              'Session 1 — Core concepts & formulas',
              'Session 2 — Guided exercises & past papers',
              'Session 3 — Final timed mock & pitfalls',
            ];

    const proposals: InlineActionProposal[] = [];
    const batchDrafts: ValidatedBatchItem[] = [];
    const warnings: string[] = [];
    let lastError: string | null = null;

    for (let idx = 0; idx < 3; idx += 1) {
      let chosen: { date: string; startsAt: string; endsAt: string } | null = null;
      const baseOffset = preferredOffsets[idx] ?? idx;
      const candidateOffsets = [baseOffset, Math.max(0, baseOffset - 1), Math.min(spanDays, baseOffset + 1), 0, 1, 2];

      for (const offset of candidateOffsets) {
        const candidateDate = clampDate(addDays(today, offset), examDateStr >= today ? examDateStr : today);
        for (const win of CANDIDATE_TIME_WINDOWS) {
          let startsAt: string;
          let endsAt: string;
          try {
            startsAt = localWallClockToUtcIso(candidateDate, win.start, timeZone);
            endsAt = localWallClockToUtcIso(candidateDate, win.end, timeZone);
          } catch {
            continue; // DST gap/overlap — skip to next window cleanly
          }
          const sMs = Date.parse(startsAt);
          const eMs = Date.parse(endsAt);
          if (sMs <= nowMs + 5 * 60 * 1000 || eMs > examStartMs) continue;
          const overlaps = busyIntervals.some((iv) => sMs < iv.end && eMs > iv.start);
          if (!overlaps) {
            chosen = { date: candidateDate, startsAt, endsAt };
            busyIntervals.push({ start: sMs, end: eMs });
            break;
          }
        }
        if (chosen) break;
      }

      if (!chosen) {
        warnings.push(
          language === 'fr'
            ? `Créneau ${idx + 1} ignoré faute de disponibilité libre avant l’examen.`
            : `Skipped session ${idx + 1}: no conflict-free slot available before the exam.`,
        );
        continue;
      }

      const itemSummary = `Revision (${chosen.date}): ${examTitle}`.slice(0, 140);
      const validated = validateProposalInput({
        actionKind: 'create_session',
        clientRequestId: `wf-rev-${idem}-${idx + 1}`,
        summary: itemSummary,
        payload: {
          title: `${examTitle} — ${blockTitles[idx]!}`.slice(0, 200),
          kind: 'revision',
          subjectId,
          startsAt: chosen.startsAt,
          endsAt: chosen.endsAt,
          timeZone,
          room: null,
          description: `Spaced revision block ahead of ${examTitle} (${examDateStr})`,
        },
      });
      batchDrafts.push({
        actionKind: validated.actionKind,
        clientRequestId: validated.clientRequestId,
        summary: validated.summary,
        payload: validated.payload,
        label: `Session ${idx + 1}`,
      });
    }

    const batchOut = await submitProposalsBatch(client, `wf-rev-${idem}`, batchDrafts);
    proposals.push(...batchOut.proposals);
    warnings.push(...batchOut.warnings);
    if (batchOut.lastError) lastError ??= batchOut.lastError;

    if (proposals.length === 0) {
      return {
        status: 'chat',
        reply: localizedBlockedMessage(lastError ?? 'no_available_slot', language),
        detectedLanguage: language,
      };
    }

    const batchSummary =
      language === 'fr'
        ? `Plan de révision (${proposals.length} séances) pour ${examTitle}`
        : language === 'ar'
          ? `خطة مراجعة (${proposals.length} حصص) لـ ${examTitle}`
          : `Revision plan (${proposals.length} sessions) for ${examTitle}`;

    return {
      status: 'action_proposals_batch',
      workflow: 'exam_revision_plan',
      summary: batchSummary,
      proposals,
      ...(warnings.length > 0 ? { warnings } : {}),
      detectedLanguage: language,
    };
  }

  // 3. Multi-card Chapter Flashcard Batch (grounded in indexed passages/chapters when available)
  if (workflow === 'chapter_flashcards') {
    const topic = (input.explicitTopic?.trim() || extractTopicFromQuestion(question)).slice(0, 120);
    if (topic.length < 2) {
      const reply =
        language === 'fr'
          ? 'Précise le chapitre ou le sujet pour générer des flashcards (ex. « Crée 3 flashcards sur les séries de Fourier »).'
          : language === 'ar'
            ? 'حدد الدرس أو الموضوع لإنشاء البطاقات (مثال: «أنشئ 3 بطاقات حول الجبر الخطي»).'
            : 'Specify a topic or chapter to draft flashcards for (e.g., “Create 3 flashcards on Fourier series”).';
      return { status: 'chat', reply, detectedLanguage: language };
    }

    const cardCount = extractRequestedCardCount(question);
    const { data: subjectsData } = await client.from('subjects').select('id,name');
    const subjects = subjectsData ?? [];
    const topicFolded = foldText(topic);
    const matchedSubject =
      (input.explicitSubjectId && UUID_RE.test(input.explicitSubjectId)
        ? subjects.find((s) => s.id === input.explicitSubjectId)
        : null) ??
      [...subjects]
        .sort((a, b) => b.name.length - a.name.length)
        .find((s) => topicFolded.includes(foldText(s.name))) ??
      null;

    // Ground against indexed document_pdf_passages or matching chapters when available (never fabricating PDF refs)
    let groundedSnippets: string[] = [];
    try {
      const { data: chaptersData } = await client
        .from('chapters')
        .select('title,description,subject_id')
        .limit(30);
      const matchingChapters = (chaptersData ?? []).filter((ch) => {
        const chTitle = foldText(ch.title);
        return (
          (chTitle.length >= 3 && (topicFolded.includes(chTitle) || chTitle.includes(topicFolded))) ||
          (matchedSubject && ch.subject_id === matchedSubject.id && ch.description)
        );
      });
      for (const ch of matchingChapters) {
        if (ch.description && ch.description.trim().length > 12) {
          groundedSnippets.push(`${ch.title}: ${ch.description.trim().slice(0, 220)}`);
        }
      }

      if (groundedSnippets.length < cardCount) {
        const { data: docsData } = await client
          .from('library_documents')
          .select('id,title,subject_id')
          .limit(8);
        const matchingDocIds = (docsData ?? [])
          .filter(
            (d): d is { id: string; title: string | null; subject_id: string | null } =>
              typeof d.id === 'string' &&
              ((matchedSubject && d.subject_id === matchedSubject.id) ||
                (typeof d.title === 'string' &&
                  (foldText(d.title).includes(topicFolded) || topicFolded.includes(foldText(d.title))))),
          )
          .map((d) => d.id)
          .slice(0, 3);
        if (matchingDocIds.length > 0) {
          const { data: passData } = await client
            .from('document_pdf_passages')
            .select('passage,page_number')
            .in('document_id', matchingDocIds)
            .order('page_number', { ascending: true })
            .limit(6);
          for (const p of passData ?? []) {
            if (p.passage && p.passage.trim().length > 30) {
              groundedSnippets.push(p.passage.trim().replace(/\s+/g, ' ').slice(0, 260));
            }
          }
        }
      }
    } catch {
      groundedSnippets = [];
    }

    const isGrounded = groundedSnippets.length > 0;
    const starterTag = isGrounded ? 'Course Grounded' : 'Starter Card';
    const noteSuffix = isGrounded
      ? `Grounded in your course notes (${topic})`
      : `Concise starter card (${topic}) — refine with your own class examples`;

    const buildLocalizedCards = (): Array<{ front: string; back: string }> => {
      if (language === 'fr') {
        return [
          {
            front: `Quelle est la définition ou l’idée centrale de « ${topic} » et ses hypothèses ?`,
            back: groundedSnippets[0] ?? `Énonce la définition exacte de ${topic}, les conditions d’application et la notation standard.`,
          },
          {
            front: `Quelle relation ou méthode principale utilise-t-on pour « ${topic} » ?`,
            back: groundedSnippets[1] ?? `Écris la formule ou démarche principale de ${topic} en précisant le domaine de validité et les unités.`,
          },
          {
            front: `Quel est le piège d’examen le plus fréquent sur « ${topic} » ?`,
            back: groundedSnippets[2] ?? `Vérifie les hypothèses préalables, les signes/conditions aux bornes et les cas limites sur ${topic}.`,
          },
          {
            front: `Comment relier « ${topic} » à un exercice type ?`,
            back: groundedSnippets[3] ?? `Identifie les données de l’énoncé, applique le théorème adapté à ${topic}, puis contrôle la cohérence du résultat.`,
          },
          {
            front: `Donne un contre-exemple ou cas limite important pour « ${topic} ».`,
            back: groundedSnippets[4] ?? `Vérifie ce qui échoue lorsqu’une hypothèse de ${topic} n’est plus satisfaite.`,
          },
        ].slice(0, cardCount);
      }
      if (language === 'ar') {
        return [
          {
            front: `ما هو التعريف أو المبدأ الأساسي في «${topic}» وما شروط تطبيقه؟`,
            back: groundedSnippets[0] ?? `اذكر التعريف الدقيق لموضوع ${topic} مع الشروط والفرضيات الأساسية.`,
          },
          {
            front: `ما العلاقة أو الطريقة الأساسية المستخدمة في «${topic}»؟`,
            back: groundedSnippets[1] ?? `اكتب القانون أو خطوات الحل الأساسية في ${topic} مع التحقق من الوحدات والمجال.`,
          },
          {
            front: `ما الخطأ الأكثر شيوعاً في الامتحانات حول «${topic}»؟`,
            back: groundedSnippets[2] ?? `تحقق من الفرضيات والإشارات والحالات الحدية قبل تطبيق النتيجة في ${topic}.`,
          },
        ].slice(0, cardCount);
      }
      return [
        {
          front: `Define the core concept or theorem of ${topic} and state its exact conditions.`,
          back: groundedSnippets[0] ?? `State the formal definition of ${topic}, its required conditions/domain, and standard notation.`,
        },
        {
          front: `What is the main formula or method used in ${topic}, and when is it valid?`,
          back: groundedSnippets[1] ?? `Write the governing equation or step-by-step method for ${topic} and check its validity limits.`,
        },
        {
          front: `What is the most common exam pitfall when solving ${topic} problems?`,
          back: groundedSnippets[2] ?? `Verify prerequisite assumptions, sign/unit consistency, and boundary edge cases in ${topic}.`,
        },
        {
          front: `How do you recognize a typical ${topic} problem in an exam?`,
          back: groundedSnippets[3] ?? `Identify the givens, verify the hypotheses for ${topic}, execute the method, and sanity-check the result.`,
        },
        {
          front: `What boundary case or counterexample breaks a naive application of ${topic}?`,
          back: groundedSnippets[4] ?? `Check what fails when one of the core assumptions of ${topic} does not hold.`,
        },
      ].slice(0, cardCount);
    };

    const drafts = buildLocalizedCards();
    const batchDrafts: ValidatedBatchItem[] = drafts.map((card, idx) => {
      const itemSummary = `Flashcard: ${card.front}`.slice(0, 120);
      const validated = validateProposalInput({
        actionKind: 'create_flashcard',
        clientRequestId: `wf-fc-${idem}-${idx + 1}`,
        summary: itemSummary,
        payload: {
          front: card.front,
          back: card.back,
          formula: null,
          subjectId: matchedSubject?.id ?? null,
          chapterNumber: null,
          note: noteSuffix,
          tags: ['Active Recall', starterTag, topic.slice(0, 24)],
        },
      });
      return {
        actionKind: validated.actionKind,
        clientRequestId: validated.clientRequestId,
        summary: validated.summary,
        payload: validated.payload,
        label: `Card ${idx + 1}`,
      };
    });

    const { proposals, warnings, lastError } = await submitProposalsBatch(client, `wf-fc-${idem}`, batchDrafts);

    if (proposals.length === 0) {
      return {
        status: 'chat',
        reply: localizedBlockedMessage(lastError ?? 'could_not_create_flashcards', language),
        detectedLanguage: language,
      };
    }

    const batchSummary =
      language === 'fr'
        ? `${proposals.length} flashcards prêtes sur « ${topic} »`
        : language === 'ar'
          ? `${proposals.length} بطاقات جاهزة حول «${topic}»`
          : `${proposals.length} flashcards drafted for "${topic}"`;

    return {
      status: 'action_proposals_batch',
      workflow: 'chapter_flashcards',
      summary: batchSummary,
      proposals,
      ...(warnings.length > 0 ? { warnings } : {}),
      detectedLanguage: language,
    };
  }

  // 4. Interactive Weak-Spot / Self-Test Practice Drill (localized FR / EN / AR)
  if (workflow === 'weak_chapter_quiz') {
    let focusTopic = (input.explicitTopic?.trim() || extractTopicFromQuestion(question)).slice(0, 100);
    if (
      focusTopic.length < 2 ||
      /^(?:my\s+)?(?:weak\s+(?:chapters?|spots?|topics?)|mes\s+points?\s+faibles?|points?\s+faibles?|نقاط\s+ضعفي)$/i.test(
        foldText(focusTopic),
      )
    ) {
      focusTopic = '';
    }

    if (!focusTopic) {
      try {
        const memRes = await client.rpc('list_student_scoped_memory');
        const memObj = memRes.data as { items?: Array<{ summary?: string; subjectLabel?: string | null }> } | null;
        const firstWeak = memObj?.items?.find((i) => typeof i.summary === 'string' && i.summary.length > 0);
        if (firstWeak?.summary) {
          focusTopic = firstWeak.subjectLabel ? `${firstWeak.subjectLabel}: ${firstWeak.summary}` : firstWeak.summary;
        }
      } catch {
        // Fallback below
      }
    }

    if (!focusTopic) {
      const { data: weakChapter } = await client
        .from('chapters')
        .select('title')
        .in('level', ['not_started', 'beginner'])
        .limit(1)
        .maybeSingle();
      focusTopic = weakChapter?.title ?? (language === 'fr' ? 'ton cours actuel' : language === 'ar' ? 'دروسك الحالية' : 'your current course');
    }

    const questions: PracticeDrillQuestion[] =
      language === 'fr'
        ? [
            {
              id: 'q1',
              difficulty: 'core',
              prompt: `Énonce avec précision la définition ou le principe central de « ${focusTopic} » ainsi que ses conditions d’application.`,
              answerGuide: `Vérifie chaque hypothèse indispensable avant d’appliquer un résultat sur ${focusTopic}, puis reformule la définition avec tes propres mots.`,
            },
            {
              id: 'q2',
              difficulty: 'exam',
              prompt: `Décris étape par étape la méthode de résolution d’un exercice classique portant sur « ${focusTopic} ».`,
              answerGuide: `Identifie d’abord les données, justifie le choix de la méthode, détaille chaque étape intermédiaire et vérifie la cohérence du résultat final.`,
            },
            {
              id: 'q3',
              difficulty: 'challenge',
              prompt: `Que se passe-t-il dans un cas limite ou lorsqu’une hypothèse clé de « ${focusTopic} » n’est pas vérifiée ?`,
              answerGuide: `Repère exactement quelle condition échoue et explique pourquoi la conclusion standard ne s’applique plus sans adaptation.`,
            },
          ]
        : language === 'ar'
          ? [
              {
                id: 'q1',
                difficulty: 'core',
                prompt: `اذكر بدقة التعريف أو المبدأ الأساسي في «${focusTopic}» مع شروط تطبيقه.`,
                answerGuide: `تحقق من جميع الشروط والفرضيات قبل تطبيق أي قانون في ${focusTopic}.`,
              },
              {
                id: 'q2',
                difficulty: 'exam',
                prompt: `اشرح خطوة بخطوة كيفية حل تمرين نموذجي حول «${focusTopic}».`,
                answerGuide: `حدّد المعطيات، اختر الطريقة المناسبة، اكتب كل خطوة بوضوح، ثم تحقق من النتيجة النهائية.`,
              },
              {
                id: 'q3',
                difficulty: 'challenge',
                prompt: `ماذا يحدث في حالة حدّية أو عند اختلال أحد شروط «${focusTopic}»؟`,
                answerGuide: `وضّح الشرط المختل ولماذا لا يمكن تطبيق النتيجة المعتادة مباشرة.`,
              },
            ]
          : [
              {
                id: 'q1',
                difficulty: 'core',
                prompt: `State the exact core definition or principle of "${focusTopic}" and list all conditions required for it to hold.`,
                answerGuide: `Check every prerequisite assumption before applying a result on ${focusTopic}, and verify the exact terminology.`,
              },
              {
                id: 'q2',
                difficulty: 'exam',
                prompt: `Outline step by step how you would solve a standard exam problem on "${focusTopic}".`,
                answerGuide: `Identify the givens, justify the chosen method, show every intermediate step clearly, and verify consistency of the final answer.`,
              },
              {
                id: 'q3',
                difficulty: 'challenge',
                prompt: `What happens in a boundary case or when one key assumption of "${focusTopic}" fails?`,
                answerGuide: `Pinpoint which assumption breaks and explain how the conclusion or method must be adapted.`,
              },
            ];

    return {
      status: 'practice_drill',
      focusTopic,
      questions,
      detectedLanguage: language,
    };
  }

  // 5. Import Timetable Subjects (from indexed category='schedule' library_documents)
  if (workflow === 'import_timetable_subjects') {
    const [{ data: schedDocs }, { data: subjectsData }] = await Promise.all([
      client
        .from('library_documents')
        .select('id,title,created_at')
        .eq('category', 'schedule')
        .order('created_at', { ascending: false })
        .limit(3),
      client.from('subjects').select('id,name'),
    ]);

    const latestSched = (schedDocs ?? []).find(
      (d): d is { id: string; title: string | null; created_at: string | null } => typeof d.id === 'string',
    ) ?? null;
    if (!latestSched) {
      const reply =
        language === 'fr'
          ? 'Aucun emploi du temps n’a encore été importé dans tes documents (catégorie « Timetable / Schedule »). Téléverse ton emploi du temps dans Documents, puis redemande-moi d’en extraire tes matières.'
          : language === 'ar'
            ? 'لم يتم رفع جدول أوقات بعد ضمن مستنداتك. ارفع جدولك أولاً في قسم المستندات ثم اطلب مني استخراج المواد.'
            : 'No timetable has been uploaded yet under "Timetable / Schedule". Upload your schedule in Documents first, then ask me to extract your subjects.';
      return { status: 'chat', reply, detectedLanguage: language };
    }
    const schedTitle = latestSched.title ?? 'Timetable';

    const { data: passData } = await client
      .from('document_pdf_passages')
      .select('passage,page_number,passage_number')
      .eq('document_id', latestSched.id)
      .order('page_number', { ascending: true })
      .order('passage_number', { ascending: true })
      .limit(12);

    const candidates = extractCandidateSubjectsFromTimetable(
      passData ?? [],
      (subjectsData ?? []).map((s) => s.name),
    );

    if (candidates.length === 0) {
      const reply =
        language === 'fr'
          ? `Aucune nouvelle matière détectable n’a été trouvée dans « ${schedTitle} » (soit elles existent déjà, soit le fichier est encore en cours d’indexation).`
          : language === 'ar'
            ? `لم يتم العثور على مواد جديدة قابلة للاستخراج من «${schedTitle}» (ربما أُضيفت مسبقاً أو لا يزال الملف قيد الفهرسة).`
            : `No new subject candidates were found in "${schedTitle}" (they may already be added or the file is still indexing).`;
      return { status: 'chat', reply, detectedLanguage: language };
    }

    const palette = ['#3B82F6', '#10B981', '#F59E0B', '#8B5CF6', '#EC4899', '#06B6D4', '#EF4444', '#6366F1'];
    const batchDrafts: ValidatedBatchItem[] = candidates.map((cand) => {
      const itemSummary = `Create subject: ${cand.name}`.slice(0, 120);
      const colorHash = createHash('sha256').update(cand.slug, 'utf8').digest()[0] ?? 0;
      const validated = validateProposalInput({
        actionKind: 'create_subject',
        clientRequestId: `timetable-subj-${latestSched.id.slice(0, 8)}-${cand.slug}`.slice(0, 128),
        summary: itemSummary,
        payload: {
          name: cand.name,
          coefficient: 3,
          color: palette[colorHash % palette.length]!,
          professor: null,
        },
      });
      return {
        actionKind: validated.actionKind,
        clientRequestId: validated.clientRequestId,
        summary: validated.summary,
        payload: validated.payload,
        label: cand.name,
      };
    });

    const { proposals, warnings, lastError } = await submitProposalsBatch(
      client,
      `timetable-subj-${latestSched.id.slice(0, 8)}`,
      batchDrafts,
    );

    if (proposals.length === 0) {
      return {
        status: 'chat',
        reply: localizedBlockedMessage(lastError ?? 'could_not_import_subjects', language),
        detectedLanguage: language,
      };
    }

    const batchSummary =
      language === 'fr'
        ? `${proposals.length} matière${proposals.length > 1 ? 's' : ''} détectée${proposals.length > 1 ? 's' : ''} depuis « ${schedTitle} »`
        : language === 'ar'
          ? `تم استخراج ${proposals.length} مواد من «${schedTitle}»`
          : `${proposals.length} subject${proposals.length > 1 ? 's' : ''} extracted from "${schedTitle}"`;

    return {
      status: 'action_proposals_batch',
      workflow: 'import_timetable_subjects',
      summary: batchSummary,
      proposals,
      ...(warnings.length > 0 ? { warnings } : {}),
      detectedLanguage: language,
    };
  }

  return {
    status: 'chat',
    reply: localizedBlockedMessage('unsupported_workflow', language),
    detectedLanguage: language,
  };
}
