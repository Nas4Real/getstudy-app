'use client';

import { useEffect, useState } from 'react';
import { Temporal } from '@js-temporal/polyfill';
import { Dialog } from '../common/Dialog';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { instantDate, printTime } from '@/lib/workspace/dates';

type StructuredActionKind = 'create_task' | 'create_session' | 'create_flashcard';
type ActionKind =
  | StructuredActionKind
  | 'refine_task'
  | 'decompose_task'
  | 'create_exam';

interface ProposalDto {
  proposalId: string;
  actionKind: ActionKind;
  status: 'pending' | 'confirmed' | 'cancelled' | 'expired';
  summary: string;
  payload: Record<string, unknown>;
  payloadSha256: string;
  clientRequestId: string;
  resultEntityType?: string | null;
  resultEntityId?: string | null;
  expiresAt: string;
  createdAt: string;
}

function todayYyyyMmDd(timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback below
  }
  return new Date().toISOString().slice(0, 10);
}

export function ActionProposalDrawer({ onClose }: { onClose: () => void }) {
  const { subjects, zone, invalidateCache, refreshReminders, notify } = useWorkspace();
  const defaultDate = todayYyyyMmDd(zone);

  const [tab, setTab] = useState<StructuredActionKind>('create_task');
  const [quickPrompt, setQuickPrompt] = useState('');

  // Task form fields
  const [taskTitle, setTaskTitle] = useState('');
  const [taskDueDate, setTaskDueDate] = useState(defaultDate);
  const [taskPriority, setTaskPriority] = useState<'high' | 'medium' | 'low'>('medium');
  const [taskSubjectId, setTaskSubjectId] = useState('');
  const [taskDescription, setTaskDescription] = useState('');

  // Session form fields
  const [sessionTitle, setSessionTitle] = useState('');
  const [sessionKind, setSessionKind] = useState<'revision' | 'university' | 'exam'>('revision');
  const [sessionSubjectId, setSessionSubjectId] = useState(subjects[0]?.id ?? '');
  const [sessionDate, setSessionDate] = useState(defaultDate);
  const [sessionStart, setSessionStart] = useState('14:00');
  const [sessionEnd, setSessionEnd] = useState('15:30');
  const [sessionRoom, setSessionRoom] = useState('');

  // Flashcard form fields
  const [cardFront, setCardFront] = useState('');
  const [cardBack, setCardBack] = useState('');
  const [cardFormula, setCardFormula] = useState('');
  const [cardSubjectId, setCardSubjectId] = useState('');

  const [preview, setPreview] = useState<ProposalDto | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [recent, setRecent] = useState<ProposalDto[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!sessionSubjectId && subjects[0]?.id) {
      setSessionSubjectId(subjects[0].id);
    }
  }, [subjects, sessionSubjectId]);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/assistant/proposals?limit=10', { cache: 'no-store', signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return;
        const data = (await res.json()) as { items?: ProposalDto[] };
        if (Array.isArray(data.items)) setRecent(data.items);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  async function submitDraft(body: Record<string, unknown>) {
    setBusy(true);
    setError('');
    setWarnings([]);
    try {
      const res = await fetch('/api/assistant/proposals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as {
        proposal?: ProposalDto;
        warnings?: string[];
        error?: { code?: string };
      };
      if (!res.ok || !data.proposal) {
        throw new Error(
          data.error?.code
            ? `Could not prepare preview (${data.error.code}).`
            : 'Could not prepare action preview.',
        );
      }
      setPreview(data.proposal);
      setWarnings(Array.isArray(data.warnings) ? data.warnings : []);
      setRecent((prev) => [data.proposal!, ...prev.filter((p) => p.proposalId !== data.proposal!.proposalId)].slice(0, 10));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not prepare preview.');
    } finally {
      setBusy(false);
    }
  }

  async function handleQuickDraft(e: React.FormEvent) {
    e.preventDefault();
    if (!quickPrompt.trim()) return;
    await submitDraft({
      prompt: quickPrompt.trim(),
      todayDate: defaultDate,
      timeZone: zone || 'UTC',
      clientRequestId: `ui-prompt-${crypto.randomUUID()}`,
    });
  }

  async function handleStructuredDraft(e: React.FormEvent) {
    e.preventDefault();
    const clientRequestId = `ui-${tab}-${crypto.randomUUID()}`;
    if (tab === 'create_task') {
      await submitDraft({
        actionKind: 'create_task',
        clientRequestId,
        payload: {
          title: taskTitle.trim(),
          dueDate: taskDueDate,
          priority: taskPriority,
          subjectId: taskSubjectId || null,
          description: taskDescription.trim() || null,
        },
      });
      return;
    }
    if (tab === 'create_session') {
      const tz = zone || 'UTC';
      let startsAt: string;
      let endsAt: string;
      try {
        startsAt = Temporal.PlainDateTime.from(`${sessionDate}T${sessionStart}:00`)
          .toZonedDateTime(tz, { disambiguation: 'reject' })
          .toInstant()
          .toString()
          .replace(/\.\d+Z$/, 'Z');
        endsAt = Temporal.PlainDateTime.from(`${sessionDate}T${sessionEnd}:00`)
          .toZonedDateTime(tz, { disambiguation: 'reject' })
          .toInstant()
          .toString()
          .replace(/\.\d+Z$/, 'Z');
      } catch {
        setError('Invalid session time for your workspace time zone (check daylight saving transition).');
        return;
      }
      await submitDraft({
        actionKind: 'create_session',
        clientRequestId,
        payload: {
          title: sessionTitle.trim(),
          kind: sessionKind,
          subjectId: sessionSubjectId,
          startsAt,
          endsAt,
          timeZone: tz,
          room: sessionRoom.trim() || null,
          description: null,
        },
      });
      return;
    }
    await submitDraft({
      actionKind: 'create_flashcard',
      clientRequestId,
      payload: {
        front: cardFront.trim(),
        back: cardBack.trim(),
        formula: cardFormula.trim() || null,
        subjectId: cardSubjectId || null,
        tags: ['Active Recall'],
        note: '',
      },
    });
  }

  async function handleConfirm(proposal: ProposalDto) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/assistant/proposals/${encodeURIComponent(proposal.proposalId)}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          confirm: true,
          payloadSha256: proposal.payloadSha256,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        confirmation?: { entityType: string; entityId: string; alreadyConfirmed?: boolean };
        error?: { code?: string };
      };
      if (!res.ok || !data.confirmation) {
        throw new Error(
          data.error?.code ? `Confirmation rejected (${data.error.code}).` : 'Unable to confirm action.',
        );
      }

      const updated: ProposalDto = {
        ...proposal,
        status: 'confirmed',
        resultEntityType: data.confirmation.entityType,
        resultEntityId: data.confirmation.entityId,
      };
      setPreview(updated);
      setRecent((prev) => prev.map((p) => (p.proposalId === updated.proposalId ? updated : p)));

      if (proposal.actionKind === 'create_task') {
        invalidateCache(['tasks', 'dashboard']);
        refreshReminders();
        notify('Task saved to your workspace.');
      } else if (proposal.actionKind === 'refine_task') {
        invalidateCache(['tasks', 'dashboard']);
        refreshReminders();
        notify('Task updated in your workspace.');
      } else if (proposal.actionKind === 'decompose_task') {
        invalidateCache(['tasks', 'dashboard']);
        refreshReminders();
        notify('Subtasks saved to your workspace.');
      } else if (proposal.actionKind === 'create_session') {
        invalidateCache(['calendar', 'dashboard']);
        refreshReminders();
        notify('Study session saved to your calendar.');
      } else if (proposal.actionKind === 'create_exam') {
        invalidateCache(['calendar', 'dashboard']);
        refreshReminders();
        notify('Exam saved to your calendar.');
      } else {
        invalidateCache(['flashcards', 'dashboard']);
        notify('Flashcard saved to your deck.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to confirm action.');
    } finally {
      setBusy(false);
    }
  }

  async function handleCancel(proposal: ProposalDto) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/assistant/proposals/${encodeURIComponent(proposal.proposalId)}/cancel`, {
        method: 'POST',
        cache: 'no-store',
      });
      const data = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
      if (!res.ok) {
        throw new Error(data.error?.code ? `Unable to cancel (${data.error.code}).` : 'Unable to cancel proposal.');
      }
      const updated: ProposalDto = { ...proposal, status: 'cancelled' };
      setPreview(updated);
      setRecent((prev) => prev.map((p) => (p.proposalId === updated.proposalId ? updated : p)));
      notify('Draft action cancelled. Nothing was written.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to cancel proposal.');
    } finally {
      setBusy(false);
    }
  }

  const subjectNameById = new Map(subjects.map((s) => [s.id, s.name]));
  const fieldLabel = (key: string): string => {
    switch (key) {
      case 'title': return 'Title';
      case 'dueDate': return 'Due date';
      case 'priority': return 'Priority';
      case 'subjectId': return 'Subject';
      case 'description': return 'Notes';
      case 'targetTaskId': return 'Target task';
      case 'parentTaskId': return 'Parent task';
      case 'subtasks': return 'Subtasks';
      case 'kind': return 'Type';
      case 'startsAt': return 'Starts';
      case 'endsAt': return 'Ends';
      case 'room': return 'Room';
      case 'front': return 'Front';
      case 'back': return 'Back';
      case 'formula': return 'Formula';
      case 'chapterNumber': return 'Chapter';
      case 'tags': return 'Tags';
      case 'note': return 'Note';
      default: return key;
    }
  };
  const actionKindLabel = (kind: ActionKind): string => {
    switch (kind) {
      case 'create_task': return 'Task';
      case 'refine_task': return 'Refine Task';
      case 'decompose_task': return 'Decompose Task';
      case 'create_session': return 'Session';
      case 'create_exam': return 'Exam';
      case 'create_flashcard': return 'Flashcard';
    }
  };
  const inputClass =
    'w-full h-11 rounded-xl bg-black border border-white/[0.12] px-3.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35 transition-colors';

  return (
    <Dialog modal label="Draft account action" onClose={onClose}>
      <div
        className="fixed inset-0 bg-black/85 z-[120] flex justify-end font-jakarta"
        onClick={onClose}
      >
        <aside
          aria-label="Draft account action"
          onClick={(e) => e.stopPropagation()}
          className="w-[94vw] max-w-[480px] h-[calc(100vh-24px)] m-3 rounded-2xl border border-white/[0.14] bg-[#050507] flex flex-col overflow-hidden"
        >
          <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.10] flex items-start justify-between gap-4">
            <div>
              <h2 className="text-base font-bold text-white tracking-tight">
                Actions
              </h2>
              <p className="text-xs text-zinc-400 mt-1">
                Preview every change first. Nothing saves until you confirm.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close action drafts"
              className="w-9 h-9 rounded-full bg-[#050507] border border-white/[0.16] text-white/85 hover:text-white hover:bg-white/[0.1] hover:border-white/30 flex items-center justify-center transition-colors cursor-pointer shrink-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/40"
            >
              <iconify-icon icon="lucide:x" width="16" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5 scrollbar-hide">
            {error && (
              <div role="alert" className="rounded-xl border border-red-500/35 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-200">
                {error}
              </div>
            )}

            {preview && (
              <section
                aria-label="Action preview"
                className={`rounded-2xl border bg-[#000000] p-4 space-y-3 ${
                  preview.status === 'confirmed'
                    ? 'border-emerald-500/35'
                    : preview.status === 'cancelled' || preview.status === 'expired'
                      ? 'border-white/[0.12]'
                      : 'border-amber-400/35'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`text-xs font-bold uppercase tracking-wider ${
                      preview.status === 'confirmed'
                        ? 'text-emerald-400'
                        : preview.status === 'pending'
                          ? 'text-amber-300'
                          : 'text-zinc-400'
                    }`}
                  >
                    {preview.status === 'pending'
                      ? 'Preview Only — Not Saved Yet'
                      : preview.status === 'confirmed'
                        ? 'Confirmed & Saved'
                        : preview.status === 'cancelled'
                          ? 'Cancelled'
                          : 'Expired'}
                  </span>
                </div>

                <p className="text-sm font-semibold text-white">{preview.summary}</p>

                <dl className="divide-y divide-white/[0.06] text-xs rounded-xl px-3 py-1 border border-white/[0.08] bg-[#050507]">
                  {Object.entries(preview.payload).map(([k, v]) => {
                    if (v === null || v === '' || k === 'timeZone') return null;
                    const display =
                      k === 'subjectId' && typeof v === 'string'
                        ? subjectNameById.get(v) ?? v
                        : (k === 'startsAt' || k === 'endsAt') && typeof v === 'string'
                          ? `${instantDate(v, typeof preview.payload.timeZone === 'string' ? preview.payload.timeZone : zone || 'UTC')} ${printTime(v, typeof preview.payload.timeZone === 'string' ? preview.payload.timeZone : zone || 'UTC')} (${typeof preview.payload.timeZone === 'string' ? preview.payload.timeZone : zone || 'UTC'})`
                          : Array.isArray(v)
                            ? k === 'subtasks'
                              ? v
                                  .map((item) => {
                                    if (item && typeof item === 'object' && 'title' in item) {
                                      const sub = item as { title?: unknown; dueDate?: unknown };
                                      const t = typeof sub.title === 'string' ? sub.title : 'Subtask';
                                      const d = typeof sub.dueDate === 'string' ? ` (${sub.dueDate})` : '';
                                      return `${t}${d}`;
                                    }
                                    return String(item);
                                  })
                                  .join(' · ')
                              : v.join(', ')
                            : String(v);
                    return (
                      <div key={k} className="flex justify-between gap-3 py-2">
                        <dt className="text-zinc-400 shrink-0">{fieldLabel(k)}</dt>
                        <dd className="text-zinc-100 text-right break-words max-w-[68%]">{display}</dd>
                      </div>
                    );
                  })}
                </dl>

                {warnings.length > 0 && (
                  <ul className="list-disc list-inside text-xs text-amber-300 space-y-1">
                    {warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                )}

                {preview.status === 'pending' && (
                  <div className="flex items-center justify-end gap-2.5 pt-1">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleCancel(preview)}
                      className="px-4 py-2 rounded-full border border-white/[0.16] text-zinc-200 hover:bg-white/[0.06] text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleConfirm(preview)}
                      className="px-4 py-2 rounded-full bg-white hover:bg-zinc-200 text-black text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {busy ? 'Saving…' : 'Confirm & Save'}
                    </button>
                  </div>
                )}
              </section>
            )}

            <form onSubmit={handleQuickDraft} className="space-y-2">
              <label htmlFor="quick-action-prompt" className="block text-xs font-semibold text-zinc-400">
                Quick Draft (FR / EN)
              </label>
              <div className="flex gap-2">
                <input
                  id="quick-action-prompt"
                  type="text"
                  value={quickPrompt}
                  onChange={(e) => setQuickPrompt(e.target.value)}
                  placeholder="e.g. Ajoute une tâche TD2 Fourier pour 2026-12-20 priorité haute"
                  className="flex-1 h-11 rounded-xl bg-black border border-white/[0.12] px-3.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35 transition-colors"
                />
                <button
                  type="submit"
                  disabled={busy || !quickPrompt.trim()}
                  className="px-4 h-11 rounded-full border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] text-white text-xs font-semibold transition-colors cursor-pointer disabled:opacity-40"
                >
                  Preview
                </button>
              </div>
            </form>

            <div className="border-t border-white/[0.08] pt-5 space-y-4">
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    ['create_task', 'Task'],
                    ['create_session', 'Session'],
                    ['create_flashcard', 'Flashcard'],
                  ] as const
                ).map(([kind, label]) => (
                  <button
                    key={kind}
                    type="button"
                    onClick={() => setTab(kind)}
                    aria-pressed={tab === kind}
                    className={`h-10 rounded-xl text-xs font-bold border transition-colors cursor-pointer ${
                      tab === kind
                        ? 'bg-white text-black border-white'
                        : 'bg-black text-zinc-300 border-white/[0.12] hover:border-white/30 hover:text-white'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <form onSubmit={handleStructuredDraft} className="space-y-3">
                {tab === 'create_task' && (
                  <>
                    <input
                      type="text"
                      required
                      maxLength={240}
                      value={taskTitle}
                      onChange={(e) => setTaskTitle(e.target.value)}
                      placeholder="Task title"
                      aria-label="Task title"
                      className={inputClass}
                    />
                    <div className="grid grid-cols-2 gap-2.5">
                      <input
                        type="date"
                        required
                        value={taskDueDate}
                        onChange={(e) => setTaskDueDate(e.target.value)}
                        aria-label="Due date"
                        className={inputClass}
                      />
                      <select
                        value={taskPriority}
                        onChange={(e) => setTaskPriority(e.target.value as 'high' | 'medium' | 'low')}
                        aria-label="Priority"
                        className={inputClass}
                      >
                        <option value="high">High priority</option>
                        <option value="medium">Medium priority</option>
                        <option value="low">Low priority</option>
                      </select>
                    </div>
                    <select
                      value={taskSubjectId}
                      onChange={(e) => setTaskSubjectId(e.target.value)}
                      aria-label="Task subject"
                      className={inputClass}
                    >
                      <option value="">No subject</option>
                      {subjects.map((s) => (
                        <option key={s.id} value={s.id}>{s.name}</option>
                      ))}
                    </select>
                    <textarea
                      rows={2}
                      maxLength={2000}
                      value={taskDescription}
                      onChange={(e) => setTaskDescription(e.target.value)}
                      placeholder="Optional notes"
                      aria-label="Task notes"
                      className="w-full rounded-xl bg-black border border-white/[0.12] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35 resize-none transition-colors"
                    />
                  </>
                )}

                {tab === 'create_session' && (
                  <>
                    <input
                      type="text"
                      required
                      maxLength={240}
                      value={sessionTitle}
                      onChange={(e) => setSessionTitle(e.target.value)}
                      placeholder="Session title"
                      aria-label="Session title"
                      className={inputClass}
                    />
                    <div className="grid grid-cols-2 gap-2.5">
                      <select
                        required
                        value={sessionSubjectId}
                        onChange={(e) => setSessionSubjectId(e.target.value)}
                        aria-label="Session subject"
                        className={inputClass}
                      >
                        {subjects.length === 0 && <option value="">Create a subject first</option>}
                        {subjects.map((s) => (
                          <option key={s.id} value={s.id}>{s.name}</option>
                        ))}
                      </select>
                      <select
                        value={sessionKind}
                        onChange={(e) => setSessionKind(e.target.value as 'revision' | 'university' | 'exam')}
                        aria-label="Session kind"
                        className={inputClass}
                      >
                        <option value="revision">Revision</option>
                        <option value="university">Class</option>
                        <option value="exam">Exam</option>
                      </select>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <input
                        type="date"
                        required
                        value={sessionDate}
                        onChange={(e) => setSessionDate(e.target.value)}
                        aria-label="Session date"
                        className="h-11 rounded-xl bg-black border border-white/[0.12] px-2.5 text-xs text-white focus:outline-none focus:border-white/35"
                      />
                      <input
                        type="time"
                        required
                        value={sessionStart}
                        onChange={(e) => setSessionStart(e.target.value)}
                        aria-label={`Start time (${zone || 'UTC'})`}
                        className="h-11 rounded-xl bg-black border border-white/[0.12] px-2.5 text-xs text-white focus:outline-none focus:border-white/35"
                      />
                      <input
                        type="time"
                        required
                        value={sessionEnd}
                        onChange={(e) => setSessionEnd(e.target.value)}
                        aria-label={`End time (${zone || 'UTC'})`}
                        className="h-11 rounded-xl bg-black border border-white/[0.12] px-2.5 text-xs text-white focus:outline-none focus:border-white/35"
                      />
                    </div>
                    <p className="text-xs text-zinc-500">
                      Time zone: {zone || 'UTC'}
                    </p>
                    <input
                      type="text"
                      maxLength={240}
                      value={sessionRoom}
                      onChange={(e) => setSessionRoom(e.target.value)}
                      placeholder="Optional room / location"
                      aria-label="Session room"
                      className={inputClass}
                    />
                  </>
                )}

                {tab === 'create_flashcard' && (
                  <>
                    <textarea
                      required
                      rows={2}
                      maxLength={2000}
                      value={cardFront}
                      onChange={(e) => setCardFront(e.target.value)}
                      placeholder="Front (question / concept)"
                      aria-label="Flashcard front"
                      className="w-full rounded-xl bg-black border border-white/[0.12] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35 resize-none transition-colors"
                    />
                    <textarea
                      required
                      rows={3}
                      maxLength={4000}
                      value={cardBack}
                      onChange={(e) => setCardBack(e.target.value)}
                      placeholder="Back (answer)"
                      aria-label="Flashcard back"
                      className="w-full rounded-xl bg-black border border-white/[0.12] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35 resize-none transition-colors"
                    />
                    <input
                      type="text"
                      maxLength={500}
                      value={cardFormula}
                      onChange={(e) => setCardFormula(e.target.value)}
                      placeholder="Optional LaTeX formula (e.g. U = R \cdot I)"
                      aria-label="Flashcard formula"
                      className={inputClass}
                    />
                    <select
                      value={cardSubjectId}
                      onChange={(e) => setCardSubjectId(e.target.value)}
                      aria-label="Flashcard subject"
                      className={inputClass}
                    >
                      <option value="">General deck</option>
                      {subjects.map((s) => (
                        <option key={s.id} value={s.id}>{s.name}</option>
                      ))}
                    </select>
                  </>
                )}

                <button
                  type="submit"
                  disabled={busy || (tab === 'create_session' && !sessionSubjectId)}
                  className="w-full py-2.5 rounded-full bg-white hover:bg-zinc-200 text-black text-sm font-bold transition-colors cursor-pointer disabled:opacity-40"
                >
                  {busy ? 'Preparing…' : 'Create Preview'}
                </button>
              </form>
            </div>

            {recent.length > 0 && (
              <div className="border-t border-white/[0.08] pt-4 space-y-2.5">
                <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                  Recent Drafts
                </h3>
                <ul className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.10] bg-black overflow-hidden">
                  {recent.map((item) => (
                    <li
                      key={item.proposalId}
                      className="flex items-center justify-between gap-2 px-3.5 py-2.5 hover:bg-white/[0.03] transition-colors"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setPreview(item);
                          setWarnings([]);
                          setError('');
                        }}
                        className="min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <div className="text-xs font-semibold text-zinc-100 truncate">{item.summary}</div>
                        <div className="text-[11px] text-zinc-500 mt-0.5">{actionKindLabel(item.actionKind)}</div>
                      </button>
                      <span
                        className={`text-[11px] font-semibold px-2.5 py-0.5 rounded-full capitalize border ${
                          item.status === 'confirmed'
                            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                            : item.status === 'pending'
                              ? 'border-amber-400/30 bg-amber-400/10 text-amber-300'
                              : 'border-white/[0.10] bg-white/[0.04] text-zinc-400'
                        }`}
                      >
                        {item.status}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </aside>
      </div>
    </Dialog>
  );
}
