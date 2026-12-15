'use client';

import { useEffect, useState } from 'react';
import { Temporal } from '@js-temporal/polyfill';
import { Dialog } from '../common/Dialog';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { instantDate, printTime } from '@/lib/workspace/dates';

type ActionKind = 'create_task' | 'create_session' | 'create_flashcard';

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

  const [tab, setTab] = useState<ActionKind>('create_task');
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
      } else if (proposal.actionKind === 'create_session') {
        invalidateCache(['calendar', 'dashboard']);
        refreshReminders();
        notify('Study session saved to your calendar.');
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

  return (
    <Dialog modal label="Draft account action" onClose={onClose}>
      <div
        className="fixed inset-0 bg-black/75 backdrop-blur-sm z-[120] flex justify-end font-jakarta"
        onClick={onClose}
      >
        <aside
          aria-label="Draft account action"
          onClick={(e) => e.stopPropagation()}
          className="w-[94vw] max-w-[480px] h-[calc(100vh-24px)] m-3 rounded-2xl border border-white/[0.12] bg-[#050507] shadow-[-24px_0_64px_rgba(0,0,0,0.95)] flex flex-col overflow-hidden"
        >
          <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between">
            <div>
              <h2 className="text-base font-bold font-space text-white tracking-tight">
                Confirm-Before-Write Actions
              </h2>
              <p className="text-xs text-zinc-400 mt-0.5">
                Preview every change first. Nothing writes until you click Confirm.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close action drafts"
              className="w-8 h-8 rounded-lg hover:bg-white/[0.07] text-zinc-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer"
            >
              <iconify-icon icon="lucide:x" width="16" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-5 space-y-5">
            {error && (
              <div role="alert" className="rounded-xl border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-200">
                {error}
              </div>
            )}

            {/* Preview & Confirm Card */}
            {preview && (
              <section
                aria-label="Action preview"
                className={`rounded-2xl border p-4 space-y-3 ${
                  preview.status === 'confirmed'
                    ? 'border-emerald-500/45 bg-emerald-500/[0.07]'
                    : preview.status === 'cancelled' || preview.status === 'expired'
                      ? 'border-white/[0.12] bg-black/70'
                      : 'border-amber-400/45 bg-amber-400/[0.06]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-space font-bold uppercase tracking-wider text-zinc-200">
                    {preview.status === 'pending'
                      ? 'Preview Only — Not Saved Yet'
                      : preview.status === 'confirmed'
                        ? 'Confirmed & Saved'
                        : preview.status === 'cancelled'
                          ? 'Cancelled'
                          : 'Expired'}
                  </span>
                  <span className="text-[11px] font-mono text-zinc-400">
                    #{preview.payloadSha256.slice(0, 10)}
                  </span>
                </div>

                <p className="text-sm font-semibold text-white">{preview.summary}</p>

                <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs bg-black/70 rounded-xl p-3 border border-white/[0.08]">
                  {Object.entries(preview.payload).map(([k, v]) => {
                    if (v === null || v === '') return null;
                    const display =
                      k === 'subjectId' && typeof v === 'string'
                        ? subjectNameById.get(v) ?? v
                        : (k === 'startsAt' || k === 'endsAt') && typeof v === 'string'
                          ? `${instantDate(v, typeof preview.payload.timeZone === 'string' ? preview.payload.timeZone : zone || 'UTC')} ${printTime(v, typeof preview.payload.timeZone === 'string' ? preview.payload.timeZone : zone || 'UTC')} (${typeof preview.payload.timeZone === 'string' ? preview.payload.timeZone : zone || 'UTC'})`
                          : Array.isArray(v)
                            ? v.join(', ')
                            : String(v);
                    return (
                      <div key={k} className="col-span-2 flex justify-between gap-3">
                        <dt className="text-zinc-400">{k}</dt>
                        <dd className="text-zinc-100 text-right break-words max-w-[68%]">{display}</dd>
                      </div>
                    );
                  })}
                </dl>

                {warnings.length > 0 && (
                  <ul className="text-xs text-amber-200 space-y-1">
                    {warnings.map((w, idx) => (
                      <li key={idx}>• {w}</li>
                    ))}
                  </ul>
                )}

                {preview.status === 'pending' && (
                  <div className="flex items-center justify-end gap-2.5 pt-1">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleCancel(preview)}
                      className="px-3.5 py-2 rounded-xl border border-white/[0.16] text-zinc-200 hover:bg-white/[0.06] text-xs font-semibold cursor-pointer disabled:opacity-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleConfirm(preview)}
                      className="px-4 py-2 rounded-xl bg-emerald-400 hover:bg-emerald-300 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
                    >
                      {busy ? 'Saving…' : 'Confirm & Save'}
                    </button>
                  </div>
                )}
              </section>
            )}

            {/* Quick FR/EN Natural-Language Draft */}
            <form onSubmit={handleQuickDraft} className="space-y-2">
              <label htmlFor="quick-action-prompt" className="block text-xs font-semibold uppercase tracking-wider text-zinc-400">
                Quick Draft (FR / EN)
              </label>
              <div className="flex gap-2">
                <input
                  id="quick-action-prompt"
                  type="text"
                  value={quickPrompt}
                  onChange={(e) => setQuickPrompt(e.target.value)}
                  placeholder="e.g. Ajoute une tâche TD2 Fourier pour 2026-12-20 priorité haute"
                  className="flex-1 rounded-xl bg-black border border-white/[0.14] px-3 py-2 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-white/35"
                />
                <button
                  type="submit"
                  disabled={busy || !quickPrompt.trim()}
                  className="px-3.5 py-2 rounded-xl bg-white/[0.10] hover:bg-white/[0.16] border border-white/[0.16] text-white text-xs font-semibold cursor-pointer disabled:opacity-40"
                >
                  Preview
                </button>
              </div>
            </form>

            {/* Structured Action Builder */}
            <div className="border-t border-white/[0.08] pt-4 space-y-4">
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
                    className={`py-2 rounded-xl text-xs font-bold border transition-colors cursor-pointer ${
                      tab === kind
                        ? 'bg-white text-black border-white'
                        : 'bg-black text-zinc-300 border-white/[0.12] hover:border-white/30'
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
                      className="w-full rounded-xl bg-black border border-white/[0.14] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-500"
                    />
                    <div className="grid grid-cols-2 gap-2.5">
                      <input
                        type="date"
                        required
                        value={taskDueDate}
                        onChange={(e) => setTaskDueDate(e.target.value)}
                        aria-label="Due date"
                        className="rounded-xl bg-black border border-white/[0.14] px-3 py-2 text-sm text-white"
                      />
                      <select
                        value={taskPriority}
                        onChange={(e) => setTaskPriority(e.target.value as 'high' | 'medium' | 'low')}
                        aria-label="Priority"
                        className="rounded-xl bg-black border border-white/[0.14] px-3 py-2 text-sm text-white"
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
                      className="w-full rounded-xl bg-black border border-white/[0.14] px-3 py-2 text-sm text-white"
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
                      className="w-full rounded-xl bg-black border border-white/[0.14] px-3.5 py-2 text-sm text-white placeholder:text-zinc-500 resize-none"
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
                      className="w-full rounded-xl bg-black border border-white/[0.14] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-500"
                    />
                    <div className="grid grid-cols-2 gap-2.5">
                      <select
                        required
                        value={sessionSubjectId}
                        onChange={(e) => setSessionSubjectId(e.target.value)}
                        aria-label="Session subject"
                        className="rounded-xl bg-black border border-white/[0.14] px-3 py-2 text-sm text-white"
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
                        className="rounded-xl bg-black border border-white/[0.14] px-3 py-2 text-sm text-white"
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
                        className="rounded-xl bg-black border border-white/[0.14] px-2.5 py-2 text-xs text-white"
                      />
                      <input
                        type="time"
                        required
                        value={sessionStart}
                        onChange={(e) => setSessionStart(e.target.value)}
                        aria-label={`Start time (${zone || 'UTC'})`}
                        className="rounded-xl bg-black border border-white/[0.14] px-2.5 py-2 text-xs text-white"
                      />
                      <input
                        type="time"
                        required
                        value={sessionEnd}
                        onChange={(e) => setSessionEnd(e.target.value)}
                        aria-label={`End time (${zone || 'UTC'})`}
                        className="rounded-xl bg-black border border-white/[0.14] px-2.5 py-2 text-xs text-white"
                      />
                    </div>
                    <p className="text-[11px] text-zinc-400">
                      Local time zone: {zone || 'UTC'}
                    </p>
                    <input
                      type="text"
                      maxLength={240}
                      value={sessionRoom}
                      onChange={(e) => setSessionRoom(e.target.value)}
                      placeholder="Optional room / location"
                      aria-label="Session room"
                      className="w-full rounded-xl bg-black border border-white/[0.14] px-3.5 py-2 text-sm text-white placeholder:text-zinc-500"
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
                      className="w-full rounded-xl bg-black border border-white/[0.14] px-3.5 py-2 text-sm text-white placeholder:text-zinc-500 resize-none"
                    />
                    <textarea
                      required
                      rows={3}
                      maxLength={4000}
                      value={cardBack}
                      onChange={(e) => setCardBack(e.target.value)}
                      placeholder="Back (answer)"
                      aria-label="Flashcard back"
                      className="w-full rounded-xl bg-black border border-white/[0.14] px-3.5 py-2 text-sm text-white placeholder:text-zinc-500 resize-none"
                    />
                    <input
                      type="text"
                      maxLength={500}
                      value={cardFormula}
                      onChange={(e) => setCardFormula(e.target.value)}
                      placeholder="Optional LaTeX formula (e.g. U = R \cdot I)"
                      aria-label="Flashcard formula"
                      className="w-full rounded-xl bg-black border border-white/[0.14] px-3.5 py-2 text-sm text-white placeholder:text-zinc-500"
                    />
                    <select
                      value={cardSubjectId}
                      onChange={(e) => setCardSubjectId(e.target.value)}
                      aria-label="Flashcard subject"
                      className="w-full rounded-xl bg-black border border-white/[0.14] px-3 py-2 text-sm text-white"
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
                  className="w-full py-2.5 rounded-xl bg-white hover:bg-zinc-200 text-black text-sm font-bold transition-colors cursor-pointer disabled:opacity-40"
                >
                  {busy ? 'Preparing…' : 'Create Preview'}
                </button>
              </form>
            </div>

            {/* Recent Proposals Audit */}
            {recent.length > 0 && (
              <div className="border-t border-white/[0.08] pt-4 space-y-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  Recent Drafts
                </h3>
                <ul className="space-y-2">
                  {recent.map((item) => (
                    <li
                      key={item.proposalId}
                      className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-black px-3 py-2"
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
                        <div className="text-[11px] text-zinc-500">{item.actionKind}</div>
                      </button>
                      <span
                        className={`text-[11px] font-semibold px-2 py-0.5 rounded-full capitalize ${
                          item.status === 'confirmed'
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : item.status === 'pending'
                              ? 'bg-amber-400/15 text-amber-300'
                              : 'bg-white/[0.06] text-zinc-400'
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
