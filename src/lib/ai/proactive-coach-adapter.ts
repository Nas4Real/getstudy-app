import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json } from '@backend/database.types';
import { Temporal } from '@js-temporal/polyfill';
import { getServiceRoleSupabase } from '../supabase/service.ts';
import { logServerEvent } from '../observability.ts';
import { emitServerMetric } from '../observability-server.ts';
import {
  classifyProactiveSituation,
  findNextConflictFreeSlot,
  formatChatOnlyEmpatheticReply,
  matchSubjectFromWorkspace,
  planProactiveCoachTurn,
  type CoachWorkspaceActiveDocument,
  type CoachWorkspaceCalendarEvent,
  type CoachWorkspaceSubject,
  type CoachWorkspaceTask,
  type ProactiveCoachActionKind,
  type ProactiveCoachOffer,
  type ProactiveMutationOffer,
  type ProactiveSituationKind,
} from './proactive-study-coach.ts';

type StudentClient = SupabaseClient<Database>;

export interface RunProactiveCoachInput {
  readonly client: StudentClient;
  readonly userId: string;
  readonly sessionId: string | null;
  readonly jwtAal: 'aal1' | 'aal2';
  readonly question: string;
  readonly timeZone: string;
  readonly activeDocumentId?: string | null;
  readonly requestId: string;
}

export interface RunProactiveCoachOutput {
  readonly status: 'chat';
  readonly reply: string;
  readonly detectedLanguage: 'fr' | 'en' | 'ar';
  readonly proactiveOffer?: ProactiveCoachOffer | null;
}

export function isProactiveCoachEnvEnabled(): boolean {
  const raw = (process.env.GETSTUDY_PROACTIVE_COACH_ENABLED ?? '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'disabled') {
    return false;
  }
  return true;
}

async function loadSubjects(client: StudentClient, userId: string): Promise<CoachWorkspaceSubject[]> {
  const { data } = await client
    .from('subjects')
    .select('id, name')
    .eq('owner_id', userId)
    .order('name', { ascending: true })
    .limit(50);
  if (!Array.isArray(data)) return [];
  return data
    .filter((row): row is { id: string; name: string } => typeof row?.id === 'string' && typeof row?.name === 'string')
    .map((row) => ({ id: row.id, name: row.name }));
}

async function loadActiveDocument(
  client: StudentClient,
  userId: string,
  activeDocumentId: string | null | undefined,
): Promise<CoachWorkspaceActiveDocument | null> {
  if (!activeDocumentId) return null;
  const { data } = await client
    .from('library_documents')
    .select('id, subject_id, file_name, title')
    .eq('owner_id', userId)
    .eq('id', activeDocumentId)
    .maybeSingle();
  if (!data || typeof data.id !== 'string' || typeof data.file_name !== 'string') {
    return null;
  }
  return {
    id: data.id,
    subjectId: typeof data.subject_id === 'string' ? data.subject_id : null,
    fileName: data.file_name,
    title: typeof data.title === 'string' ? data.title : data.file_name,
  };
}

export async function loadUpcomingCalendarEvents(
  client: StudentClient,
  nowIso: string,
  horizonDays = 7,
): Promise<CoachWorkspaceCalendarEvent[]> {
  const fromDate = Temporal.Instant.from(nowIso)
    .toZonedDateTimeISO('UTC')
    .toPlainDate()
    .subtract({ days: 1 })
    .toString();
  const throughDate = Temporal.Instant.from(nowIso)
    .toZonedDateTimeISO('UTC')
    .toPlainDate()
    .add({ days: horizonDays + 1 })
    .toString();
  const { data } = await client.rpc('list_calendar_events', {
    p_from: fromDate,
    p_through: throughDate,
  });
  if (!Array.isArray(data)) return [];
  return data
    .filter((ev) => typeof ev?.starts_at === 'string' && typeof ev?.ends_at === 'string')
    .map((ev) => ({
      startsAt: ev.starts_at,
      endsAt: ev.ends_at,
      title: ev.title,
      kind: ev.kind,
      subjectId: ev.subject_id,
    }));
}

async function loadIncompleteTasks(client: StudentClient, userId: string): Promise<CoachWorkspaceTask[]> {
  const { data } = await client
    .from('tasks')
    .select('id, title, subject_id, due_date')
    .eq('owner_id', userId)
    .eq('completed', false)
    .order('due_date', { ascending: true })
    .limit(20);
  if (!Array.isArray(data)) return [];
  return data
    .filter((row): row is { id: string; title: string; subject_id: string | null; due_date: string } =>
      typeof row?.id === 'string' && typeof row?.title === 'string',
    )
    .map((row) => ({
      id: row.id,
      title: row.title,
      subjectId: row.subject_id ?? null,
      dueDate: row.due_date ?? null,
    }));
}

async function loadDueFlashcardsCount(
  client: StudentClient,
  userId: string,
  subjectId: string | null,
  todayDate: string,
): Promise<number> {
  let query = client
    .from('flashcards')
    .select('id', { count: 'exact', head: true })
    .eq('owner_id', userId)
    .lte('next_review_date', todayDate);
  if (subjectId) {
    query = query.eq('subject_id', subjectId);
  }
  const { count } = await query;
  return typeof count === 'number' && Number.isFinite(count) ? count : 0;
}

/**
 * Executes a deterministic, situation-scoped Proactive Study Coach turn.
 * Zero extra LLM calls; zero blind DB fan-out; fails closed to text-only reply
 * whenever the env kill switch is off, service_role is unavailable, or the
 * atomic Postgres governor suppresses the offer.
 */
export async function runProactiveStudyCoach(
  input: RunProactiveCoachInput,
): Promise<RunProactiveCoachOutput | null> {
  const classified = classifyProactiveSituation(input.question);

  if (!classified.matched) {
    if (classified.chatOnly) {
      return {
        status: 'chat',
        reply: formatChatOnlyEmpatheticReply(classified.language),
        detectedLanguage: classified.language,
        proactiveOffer: null,
      };
    }
    return null;
  }

  emitServerMetric('ai.proactive.classified', 1, {
    situation: classified.situation,
    language: classified.language,
  });

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const todayDate = Temporal.Instant.from(nowIso)
    .toZonedDateTimeISO(input.timeZone)
    .toPlainDate()
    .toString();

  // Strictly situation-scoped minimal reads (Amendment 10 / v3.1)
  let subjects: CoachWorkspaceSubject[] = [];
  let calendarEvents: CoachWorkspaceCalendarEvent[] = [];
  let incompleteTasks: CoachWorkspaceTask[] = [];
  let dueFlashcardsCount = 0;
  let activeDocument: CoachWorkspaceActiveDocument | null = null;

  if (classified.situation === 'assignment_overwhelm') {
    [subjects, incompleteTasks] = await Promise.all([
      loadSubjects(input.client, input.userId),
      loadIncompleteTasks(input.client, input.userId),
    ]);
  } else if (classified.situation === 'forgetting_material') {
    subjects = await loadSubjects(input.client, input.userId);
    const matched = matchSubjectFromWorkspace(classified.rawQuestion, subjects, null, false);
    dueFlashcardsCount = await loadDueFlashcardsCount(
      input.client,
      input.userId,
      matched?.id ?? null,
      todayDate,
    );
    // Only read calendar if due flashcards === 0!
    if (dueFlashcardsCount === 0) {
      [calendarEvents, activeDocument] = await Promise.all([
        loadUpcomingCalendarEvents(input.client, nowIso, 4),
        loadActiveDocument(input.client, input.userId, input.activeDocumentId),
      ]);
    }
  } else {
    // pause_and_resume | casual_exam_mention | falling_behind
    [subjects, calendarEvents, activeDocument] = await Promise.all([
      loadSubjects(input.client, input.userId),
      loadUpcomingCalendarEvents(input.client, nowIso, 7),
      loadActiveDocument(input.client, input.userId, input.activeDocumentId),
    ]);
  }

  const planned = planProactiveCoachTurn({
    classified,
    nowIso,
    timeZone: input.timeZone,
    subjects,
    calendarEvents,
    incompleteTasks,
    dueFlashcardsCount,
    activeDocument,
  });

  const fullReply = planned.clarifyingQuestion
    ? `${planned.reply}\n\n${planned.clarifyingQuestion}`
    : planned.reply;

  if (!planned.candidate || !isProactiveCoachEnvEnabled()) {
    return {
      status: 'chat',
      reply: fullReply,
      detectedLanguage: classified.language,
      proactiveOffer: null,
    };
  }

  // Fail closed to text-only reply if service_role client or live sessionId is missing
  const serviceClient = getServiceRoleSupabase();
  if (!serviceClient || !input.sessionId) {
    emitServerMetric('ai.proactive.suppressed', 1, {
      situation: classified.situation,
      reason: 'issuance_unavailable',
    });
    return {
      status: 'chat',
      reply: fullReply,
      detectedLanguage: classified.language,
      proactiveOffer: null,
    };
  }

  // Read-only navigation offer (Guardrail E + Refinement #3)
  if (planned.candidate.kind === 'navigation') {
    const claimRes = await serviceClient.rpc('course_ai_claim_navigation_offer', {
      p_owner_id: input.userId,
      p_session_id: input.sessionId,
      p_jwt_aal: input.jwtAal,
      p_situation_kind: planned.candidate.situationKind,
    });
    const rec =
      !claimRes.error && claimRes.data && typeof claimRes.data === 'object'
        ? (claimRes.data as Record<string, unknown>)
        : null;
    if (rec?.status !== 'issued' || typeof rec.navigationId !== 'string') {
      emitServerMetric('ai.proactive.suppressed', 1, {
        situation: classified.situation,
        reason: typeof rec?.reason === 'string' ? rec.reason : 'governor_denied',
      });
      return {
        status: 'chat',
        reply: fullReply,
        detectedLanguage: classified.language,
        proactiveOffer: null,
      };
    }

    emitServerMetric('ai.proactive.issued', 1, {
      situation: classified.situation,
      kind: 'navigation',
    });
    return {
      status: 'chat',
      reply: fullReply,
      detectedLanguage: classified.language,
      proactiveOffer: {
        kind: 'navigation',
        navigationId: rec.navigationId,
        situationKind: planned.candidate.situationKind,
        navigationAction: planned.candidate.navigationAction,
        title: planned.candidate.title,
        subtitle: planned.candidate.subtitle,
        targetHref: planned.candidate.targetHref,
        dueCount: planned.candidate.dueCount,
        subjectId: planned.candidate.subjectId,
        primaryCtaLabel: planned.candidate.primaryCtaLabel,
      },
    };
  }

  // Mutation offer -> issue immutable server-owned row in course_ai.proactive_coach_offers
  const issueRes = await serviceClient.rpc('course_ai_issue_proactive_offer', {
    p_owner_id: input.userId,
    p_session_id: input.sessionId,
    p_jwt_aal: input.jwtAal,
    p_situation_kind: planned.candidate.situationKind,
    p_coach_action_kind: planned.candidate.actionKind,
    p_summary: planned.candidate.summary,
    p_payload: planned.candidate.payload as Json,
    p_attach_document_id: planned.candidate.attachDocumentId,
    p_replaces_offer_id: null,
  });

  const rec =
    !issueRes.error && issueRes.data && typeof issueRes.data === 'object'
      ? (issueRes.data as Record<string, unknown>)
      : null;

  if (rec?.status !== 'issued' || typeof rec.offerId !== 'string' || typeof rec.expiresAt !== 'string') {
    const suppressReason = typeof rec?.reason === 'string' ? rec.reason : typeof rec?.error === 'string' ? rec.error : 'issuance_failed';
    emitServerMetric('ai.proactive.suppressed', 1, {
      situation: classified.situation,
      reason: suppressReason,
    });
    logServerEvent({
      level: 'info',
      scope: 'assistant.proactive',
      event: 'offer_suppressed',
      status: 200,
      durationMs: 0,
      outcome: 'ok',
      correlationId: input.requestId,
      entryPoint: 'http',
    });
    return {
      status: 'chat',
      reply: fullReply,
      detectedLanguage: classified.language,
      proactiveOffer: null,
    };
  }

  const attachmentBound = rec.attachmentBound === true;
  const boundFileName =
    attachmentBound && typeof rec.attachmentFileName === 'string'
      ? rec.attachmentFileName
      : planned.candidate.attachmentFileName;

  emitServerMetric('ai.proactive.issued', 1, {
    situation: classified.situation,
    kind: 'mutation',
    action: planned.candidate.actionKind,
  });

  const offer: ProactiveMutationOffer = {
    kind: 'mutation',
    offerId: rec.offerId,
    situationKind: planned.candidate.situationKind,
    actionKind: planned.candidate.actionKind,
    title: planned.candidate.title,
    subtitle: planned.candidate.subtitle,
    details: planned.candidate.details,
    ...(planned.candidate.steps ? { steps: planned.candidate.steps } : {}),
    primaryCtaLabel: planned.candidate.primaryCtaLabel,
    expiresAt: rec.expiresAt,
    attachmentPreview:
      attachmentBound && planned.candidate.attachDocumentId && boundFileName && planned.candidate.attachmentSubjectName
        ? {
            documentId: planned.candidate.attachDocumentId,
            fileName: boundFileName,
            subjectName: planned.candidate.attachmentSubjectName,
          }
        : null,
  };

  return {
    status: 'chat',
    reply: fullReply,
    detectedLanguage: classified.language,
    proactiveOffer: offer,
  };
}

/**
 * Computes & issues 1 bounded conflict-recovery replacement offer when
 * accept_proactive_coach_offer returns `slot_conflict`.
 * Strictly respects durable opt-out, quiet mode, and max replacement_depth <= 2
 * inside course_ai_issue_proactive_offer (Guardrail B).
 */
export async function issueConflictReplacementOffer(input: {
  readonly client: StudentClient;
  readonly userId: string;
  readonly sessionId: string | null;
  readonly jwtAal: 'aal1' | 'aal2';
  readonly conflictedOfferId: string;
  readonly situationKind: ProactiveSituationKind;
  readonly actionKind: ProactiveCoachActionKind;
  readonly originalPayload: Record<string, unknown>;
  readonly attachDocumentId: string | null;
}): Promise<ProactiveMutationOffer | null> {
  if (!isProactiveCoachEnvEnabled()) return null;
  if (input.actionKind !== 'create_session') return null;

  const serviceClient = getServiceRoleSupabase();
  if (!serviceClient || !input.sessionId) return null;

  const subjectId = typeof input.originalPayload.subjectId === 'string' ? input.originalPayload.subjectId : null;
  const title = typeof input.originalPayload.title === 'string' ? input.originalPayload.title : null;
  const timeZone = typeof input.originalPayload.timeZone === 'string' ? input.originalPayload.timeZone : 'UTC';
  const origStartsAt = typeof input.originalPayload.startsAt === 'string' ? input.originalPayload.startsAt : null;
  const origEndsAt = typeof input.originalPayload.endsAt === 'string' ? input.originalPayload.endsAt : null;
  if (!subjectId || !title || !origStartsAt || !origEndsAt) return null;

  const durationMinutes = Math.max(
    15,
    Math.min(180, Math.round((Date.parse(origEndsAt) - Date.parse(origStartsAt)) / 60_000)),
  );
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const existingEvents = await loadUpcomingCalendarEvents(input.client, nowIso, 7);

  const nextSlot = findNextConflictFreeSlot({
    nowIso,
    timeZone,
    durationMinutes,
    existingEvents,
    bufferMinutes: 15,
    preferTomorrow: false,
    excludeStartIso: origStartsAt,
  });
  if (!nextSlot) return null;

  const nextPayload = {
    ...input.originalPayload,
    startsAt: nextSlot.startsAtIso,
    endsAt: nextSlot.endsAtIso,
  };

  const issueRes = await serviceClient.rpc('course_ai_issue_proactive_offer', {
    p_owner_id: input.userId,
    p_session_id: input.sessionId,
    p_jwt_aal: input.jwtAal,
    p_situation_kind: input.situationKind,
    p_coach_action_kind: input.actionKind,
    p_summary: `Schedule revision: ${title}`.slice(0, 200),
    p_payload: nextPayload as Json,
    p_attach_document_id: input.attachDocumentId,
    p_replaces_offer_id: input.conflictedOfferId,
  });

  const rec =
    !issueRes.error && issueRes.data && typeof issueRes.data === 'object'
      ? (issueRes.data as Record<string, unknown>)
      : null;
  if (rec?.status !== 'issued' || typeof rec.offerId !== 'string' || typeof rec.expiresAt !== 'string') {
    return null;
  }

  return {
    kind: 'mutation',
    offerId: rec.offerId,
    situationKind: input.situationKind,
    actionKind: input.actionKind,
    title,
    subtitle: `${nextSlot.localDate}, ${nextSlot.localStartLabel}–${nextSlot.localEndLabel}`,
    details: [`${durationMinutes} min`, '15 min buffer'],
    primaryCtaLabel: 'Schedule new slot',
    expiresAt: rec.expiresAt,
    attachmentPreview:
      rec.attachmentBound === true && input.attachDocumentId && typeof rec.attachmentFileName === 'string'
        ? {
            documentId: input.attachDocumentId,
            fileName: rec.attachmentFileName,
            subjectName: '',
          }
        : null,
  };
}
