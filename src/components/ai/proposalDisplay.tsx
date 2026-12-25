'use client';

import type { ReactNode } from 'react';
import type { SubjectRow } from '@/lib/workspace/data';

export interface ProposalDisplayField {
  readonly key: string;
  readonly label: string;
  readonly value: ReactNode;
}

const ACTION_KIND_LABELS: Readonly<Record<string, string>> = {
  create_subject: 'New Subject',
  create_chapter: 'New Chapter',
  create_task: 'New Task',
  refine_task: 'Update Task',
  decompose_task: 'Break Down Task',
  create_session: 'Study Session',
  create_exam: 'Exam',
  create_flashcard: 'Flashcard',
};

const ACTION_KIND_SHORT_TAGS: Readonly<Record<string, string>> = {
  create_subject: 'Subject',
  create_chapter: 'Chapter',
  create_task: 'Task',
  refine_task: 'Update',
  decompose_task: 'Steps',
  create_session: 'Session',
  create_exam: 'Exam',
  create_flashcard: 'Flashcard',
};

const FIELD_ORDER_BY_KIND: Readonly<Record<string, readonly string[]>> = {
  create_subject: ['name', 'coefficient', 'color', 'professor'],
  create_chapter: ['title', 'subjectId', 'number', 'difficulty', 'level', 'description'],
  create_task: ['title', 'subjectId', 'dueDate', 'priority', 'description'],
  refine_task: ['title', 'subjectId', 'dueDate', 'priority', 'description'],
  decompose_task: ['subtasks'],
  create_session: ['title', 'subjectId', 'startsAt', 'endsAt', 'kind', 'room'],
  create_exam: ['title', 'subjectId', 'startsAt', 'endsAt', 'room'],
  create_flashcard: ['front', 'back', 'subjectId', 'formula', 'tags'],
};

const FIELD_LABELS: Readonly<Record<string, string>> = {
  name: 'Subject',
  coefficient: 'Coefficient',
  color: 'Color',
  professor: 'Instructor',
  title: 'Title',
  subjectId: 'Subject',
  number: 'Chapter #',
  difficulty: 'Difficulty',
  level: 'Mastery',
  description: 'Notes',
  dueDate: 'Due Date',
  priority: 'Priority',
  startsAt: 'Starts',
  endsAt: 'Ends',
  kind: 'Type',
  room: 'Room',
  front: 'Front',
  back: 'Back',
  formula: 'Formula',
  tags: 'Tags',
  subtasks: 'Steps',
};

const LEVEL_LABELS: Readonly<Record<string, string>> = {
  not_started: 'Not Started',
  beginner: 'Beginner',
  intermediate: 'Intermediate',
  mastered: 'Mastered',
};

const DIFFICULTY_LABELS: Readonly<Record<string, string>> = {
  easy: 'Easy',
  medium: 'Medium',
  hard: 'Hard',
};

const PRIORITY_LABELS: Readonly<Record<string, string>> = {
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

const SESSION_KIND_LABELS: Readonly<Record<string, string>> = {
  revision: 'Revision',
  class: 'Class',
  lecture: 'Lecture',
  lab: 'Lab',
  exam: 'Exam',
  study: 'Study',
};

export function formatActionKindLabel(actionKind: string): string {
  return ACTION_KIND_LABELS[actionKind] ?? actionKind.replace(/_/g, ' ');
}

export function formatActionKindShortTag(actionKind: string): string {
  return ACTION_KIND_SHORT_TAGS[actionKind] ?? actionKind.replace(/_/g, ' ');
}

export function formatProposalConfirmError(code: string): string {
  switch (code) {
    case 'chapter_number_conflict':
      return 'That chapter number already exists in this subject.';
    case 'subject_not_found':
      return 'The selected subject no longer exists.';
    case 'task_not_found':
      return 'The target task was deleted or moved.';
    case 'proposal_expired':
      return 'This draft expired. Ask again in chat to generate a fresh one.';
    case 'proposal_already_confirmed':
      return 'Already applied to your workspace.';
    case 'proposal_cancelled':
      return 'This draft was already cancelled.';
    case 'account_ai_paused':
      return 'AI actions are currently paused for your account.';
    case 'global_ai_disabled':
      return 'AI actions are temporarily unavailable.';
    case 'sign_in_required':
    case 'unauthenticated':
      return 'Your session expired. Sign in again to confirm.';
    default:
      return 'Could not apply this action right now.';
  }
}

export type ProposalSubjectRef = Pick<SubjectRow, 'id' | 'name'> & {
  readonly color?: string | null;
};

const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function resolveSafeHexColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return SAFE_HEX_COLOR_RE.test(trimmed) ? trimmed : null;
}

const DEFAULT_ACTION_ACCENTS: Readonly<Record<string, string>> = {
  create_exam: '#FB7185',
  create_session: '#38BDF8',
  create_task: '#34D399',
  refine_task: '#34D399',
  decompose_task: '#34D399',
  create_subject: '#38BDF8',
  create_chapter: '#FBBF24',
  create_flashcard: '#A78BFA',
};

export function resolveProposalSubject(
  payload: Record<string, unknown>,
  subjects: readonly ProposalSubjectRef[],
): { readonly name: string | null; readonly color: string | null } {
  if (typeof payload.subjectId === 'string' && payload.subjectId.trim()) {
    const match = subjects.find(
      (s) => s.id.toLowerCase() === payload.subjectId!.toString().toLowerCase(),
    );
    if (match) {
      return {
        name: match.name,
        color: resolveSafeHexColor(match.color),
      };
    }
  }
  if (typeof payload.subjectName === 'string' && payload.subjectName.trim()) {
    const target = payload.subjectName.trim().toLowerCase();
    const match = subjects.find((s) => s.name.toLowerCase() === target);
    return {
      name: payload.subjectName.trim(),
      color: resolveSafeHexColor(match?.color),
    };
  }
  return { name: null, color: null };
}

export function resolveProposalAccentColor(
  actionKind: string,
  payload: Record<string, unknown>,
  subjects: readonly ProposalSubjectRef[],
): { readonly color: string; readonly isSubjectColor: boolean } {
  if (actionKind === 'create_subject') {
    const ownColor = resolveSafeHexColor(payload.color);
    if (ownColor) return { color: ownColor, isSubjectColor: true };
  }
  const subj = resolveProposalSubject(payload, subjects);
  if (subj.color) return { color: subj.color, isSubjectColor: true };
  return { color: DEFAULT_ACTION_ACCENTS[actionKind] ?? '#A1A1AA', isSubjectColor: false };
}

export interface FormattedDateParts {
  readonly month: string;
  readonly day: string;
  readonly weekday: string;
  readonly time: string;
  readonly dateKey: string;
}

export function extractDateParts(raw: unknown, timeZone?: string): FormattedDateParts | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return null;
  const tzOpt = timeZone ? { timeZone } : {};
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      ...tzOpt,
      month: 'short',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      year: 'numeric',
    }).formatToParts(dt);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    const hour = get('hour') === '24' ? '00' : get('hour');
    return {
      month: get('month').toUpperCase(),
      day: get('day').replace(/^0/, ''),
      weekday: get('weekday'),
      time: `${hour}:${get('minute')}`,
      dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    };
  } catch {
    return null;
  }
}

export function formatDurationLabel(startsAt: unknown, endsAt: unknown): string | null {
  if (typeof startsAt !== 'string' || typeof endsAt !== 'string') return null;
  const s = Date.parse(startsAt);
  const e = Date.parse(endsAt);
  if (Number.isNaN(s) || Number.isNaN(e) || e <= s) return null;
  const mins = Math.round((e - s) / 60000);
  if (mins < 60) return `${mins} min`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins} min`;
}

export function formatRelativeDayLabel(startsAt: unknown, timeZone?: string): string | null {
  const target = extractDateParts(startsAt, timeZone);
  if (!target) return null;
  const nowParts = extractDateParts(new Date().toISOString(), timeZone);
  const tomorrowParts = extractDateParts(
    new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    timeZone,
  );
  if (nowParts && target.dateKey === nowParts.dateKey) return 'Today';
  if (tomorrowParts && target.dateKey === tomorrowParts.dateKey) return 'Tomorrow';
  return `${target.weekday}, ${target.month.charAt(0)}${target.month.slice(1).toLowerCase()} ${target.day}`;
}

export function formatDueDateShort(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim();
  const isoDateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (isoDateMatch) {
    const dt = new Date(`${trimmed}T12:00:00Z`);
    if (!Number.isNaN(dt.getTime())) {
      return new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
      }).format(dt);
    }
  }
  const dt = new Date(trimmed);
  if (!Number.isNaN(dt.getTime())) {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
    }).format(dt);
  }
  return trimmed;
}

export function formatSessionKindLabel(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return 'Study';
  return SESSION_KIND_LABELS[raw.trim().toLowerCase()] ?? raw.trim();
}

export function formatDifficultyMeta(raw: unknown): { readonly label: string; readonly className: string } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const key = raw.trim().toLowerCase();
  const label = DIFFICULTY_LABELS[key] ?? raw.trim();
  const className =
    key === 'hard' ? 'text-rose-400' : key === 'medium' ? 'text-amber-300' : 'text-emerald-400';
  return { label, className };
}

export function formatPriorityMeta(raw: unknown): { readonly label: string; readonly className: string } | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const key = raw.trim().toLowerCase();
  const label = PRIORITY_LABELS[key] ?? raw.trim();
  const className =
    key === 'high' ? 'text-rose-400' : key === 'medium' ? 'text-amber-300' : 'text-emerald-400';
  return { label: `${label} Priority`, className };
}

export function formatBatchItemMeta(
  actionKind: string,
  payload: Record<string, unknown>,
  subjects: readonly ProposalSubjectRef[],
): string {
  const tz = typeof payload.timeZone === 'string' ? payload.timeZone : undefined;
  const subj = resolveProposalSubject(payload, subjects);
  const parts: string[] = [];

  if (actionKind === 'create_exam' || actionKind === 'create_session') {
    const start = extractDateParts(payload.startsAt, tz);
    const end = extractDateParts(payload.endsAt, tz);
    const dayLabel = formatRelativeDayLabel(payload.startsAt, tz);
    if (dayLabel) parts.push(dayLabel);
    if (start) {
      parts.push(end ? `${start.time}–${end.time}` : start.time);
    }
    const dur = formatDurationLabel(payload.startsAt, payload.endsAt);
    if (actionKind === 'create_session' && dur) parts.push(dur);
    if (typeof payload.room === 'string' && payload.room.trim()) parts.push(payload.room.trim());
    if (parts.length === 0 && subj.name) parts.push(subj.name);
    return parts.join(' · ');
  }

  if (actionKind === 'create_task' || actionKind === 'refine_task') {
    const due = formatDueDateShort(payload.dueDate);
    if (due) parts.push(`Due ${due}`);
    const prio = formatPriorityMeta(payload.priority);
    if (prio) parts.push(prio.label);
    if (subj.name) parts.push(subj.name);
    return parts.join(' · ');
  }

  if (actionKind === 'decompose_task') {
    const subtasks = Array.isArray(payload.subtasks) ? payload.subtasks.length : 0;
    if (subtasks > 0) parts.push(`${subtasks} ${subtasks === 1 ? 'subtask' : 'subtasks'}`);
    if (subj.name) parts.push(subj.name);
    return parts.join(' · ');
  }

  if (actionKind === 'create_subject') {
    if (payload.coefficient !== undefined && payload.coefficient !== null) {
      parts.push(`Coeff ${String(payload.coefficient)}`);
    }
    if (typeof payload.professor === 'string' && payload.professor.trim()) {
      parts.push(payload.professor.trim());
    }
    return parts.join(' · ');
  }

  if (actionKind === 'create_chapter') {
    if (typeof payload.number === 'number') parts.push(`Ch. ${String(payload.number).padStart(2, '0')}`);
    if (subj.name) parts.push(subj.name);
    const diff = formatDifficultyMeta(payload.difficulty);
    if (diff) parts.push(diff.label);
    return parts.join(' · ');
  }

  if (actionKind === 'create_flashcard') {
    if (subj.name) parts.push(subj.name);
    if (typeof payload.formula === 'string' && payload.formula.trim()) parts.push('Includes formula');
    return parts.join(' · ');
  }

  if (subj.name) parts.push(subj.name);
  return parts.join(' · ');
}

function formatShortTimestamp(iso: string, timeZone?: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, {
      ...(timeZone ? { timeZone } : {}),
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(dt);
  } catch {
    return dt.toLocaleString();
  }
}

export function buildProposalDisplayFields(
  actionKind: string,
  payload: Record<string, unknown>,
  subjects: readonly ProposalSubjectRef[],
): ProposalDisplayField[] {
  const subjectById = new Map(subjects.map((s) => [s.id.toLowerCase(), s]));
  const orderedKeys = FIELD_ORDER_BY_KIND[actionKind] ?? Object.keys(payload);
  const tz = typeof payload.timeZone === 'string' ? payload.timeZone : undefined;
  const fields: ProposalDisplayField[] = [];

  for (const key of orderedKeys) {
    const raw = payload[key];

    if (actionKind === 'create_chapter' && key === 'number') {
      fields.push({
        key,
        label: FIELD_LABELS[key] ?? key,
        value: typeof raw === 'number' ? `Ch. ${raw}` : 'Auto',
      });
      continue;
    }

    if (raw === null || raw === undefined) continue;
    if (typeof raw === 'string' && raw.trim().length === 0) continue;

    if (key === 'subjectId' && typeof raw === 'string') {
      const matched = subjectById.get(raw.toLowerCase());
      const name = matched?.name ?? 'Linked Subject';
      const subjColor = resolveSafeHexColor(matched?.color);
      fields.push({
        key,
        label: FIELD_LABELS[key] ?? 'Subject',
        value: subjColor ? (
          <span style={{ color: subjColor }} className="font-semibold">
            {name}
          </span>
        ) : (
          name
        ),
      });
      continue;
    }

    if (key === 'color' && typeof raw === 'string') {
      const safeColor = resolveSafeHexColor(raw);
      fields.push({
        key,
        label: FIELD_LABELS[key] ?? 'Color',
        value: (
          <span
            className="font-space font-semibold tabular-nums"
            style={safeColor ? { color: safeColor } : undefined}
          >
            {raw.toUpperCase()}
          </span>
        ),
      });
      continue;
    }

    if (key === 'startsAt' || key === 'endsAt') {
      fields.push({
        key,
        label: FIELD_LABELS[key] ?? key,
        value: (
          <span className="font-space tabular-nums">
            {formatShortTimestamp(String(raw), tz)}
          </span>
        ),
      });
      continue;
    }

    if (key === 'level' && typeof raw === 'string') {
      fields.push({ key, label: 'Mastery', value: LEVEL_LABELS[raw] ?? raw });
      continue;
    }

    if (key === 'difficulty' && typeof raw === 'string') {
      const meta = formatDifficultyMeta(raw);
      fields.push({
        key,
        label: 'Difficulty',
        value: meta ? <span className={`font-bold ${meta.className}`}>{meta.label}</span> : raw,
      });
      continue;
    }

    if (key === 'priority' && typeof raw === 'string') {
      const meta = formatPriorityMeta(raw);
      fields.push({
        key,
        label: 'Priority',
        value: meta ? <span className={`font-bold ${meta.className}`}>{meta.label}</span> : raw,
      });
      continue;
    }

    if (key === 'tags' && Array.isArray(raw)) {
      const cleaned = raw.map((t) => String(t)).filter(Boolean);
      if (cleaned.length === 0) continue;
      fields.push({ key, label: 'Tags', value: cleaned.join(' · ') });
      continue;
    }

    if (key === 'subtasks' && Array.isArray(raw)) {
      const titles = raw
        .map((item) =>
          item && typeof item === 'object' ? String((item as Record<string, unknown>).title ?? '') : '',
        )
        .filter(Boolean);
      if (titles.length === 0) continue;
      fields.push({
        key,
        label: `Steps (${titles.length})`,
        value: (
          <ul className="space-y-1 mt-0.5 text-[14px] text-zinc-200 list-disc list-inside">
            {titles.slice(0, 6).map((t, i) => (
              <li key={i} className="truncate">
                {t}
              </li>
            ))}
          </ul>
        ),
      });
      continue;
    }

    fields.push({
      key,
      label: FIELD_LABELS[key] ?? key,
      value: String(raw),
    });
  }

  return fields;
}
