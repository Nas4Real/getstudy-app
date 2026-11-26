import { Dialog } from '../common/Dialog';
import React, { useState } from 'react';
import type { TaskData } from '../../types';

interface EditTaskModalProps {
  isOpen: boolean;
  task: TaskData;
  subjects: ReadonlyArray<{ id: string; name: string }>;
  onClose: () => void;
  onSave: (updatedTask: TaskData) => Promise<void>;
  onEditSubtasks: (draft: TaskData) => void;
}

export const EditTaskModal: React.FC<EditTaskModalProps> = ({
  isOpen, task, subjects, onClose, onSave, onEditSubtasks,
}) => {
  const [title, setTitle] = useState(task.title);
  const [subjectId, setSubjectId] = useState(task.subjectId ?? '');
  const [dueDate, setDueDate] = useState(task.dueDate);
  const [priority, setPriority] = useState(task.priority);
  const [description, setDescription] = useState(task.description ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  if (!isOpen) return null;

  function close() {
    if (!saving) onClose();
  }

  function readDraft() {
    const subject = subjects.find(({ id }) => id === subjectId);
    if (subjectId && !subject) {
      setError('That subject is no longer available.');
      return undefined;
    }
    return { ...task, title: title.trim(), subject: subject?.name ?? 'No subject', subjectId: subject?.id,
      dueDate, priority, description: description.trim() };
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    const draft = readDraft();
    if (!draft) return;
    setSaving(true);
    setError('');
    try {
      await onSave(draft);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not update this task.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog label="Edit Task" onClose={close}>
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 animate-in fade-in duration-150">
      <section
        aria-labelledby="edit-task-title-heading"
        className="w-full max-w-[520px] max-h-[92vh] flex flex-col rounded-2xl border border-[#2a2a2e] bg-[#101012] shadow-2xl overflow-hidden animate-in zoom-in-95 duration-150"
      >
        {/* Header */}
        <div className="flex items-start justify-between border-b border-borderPanel p-4 sm:px-6 sm:py-5 shrink-0">
          <div className="flex items-start gap-3.5">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[#38bdf8]/30 bg-[#38bdf8]/10 text-[#38bdf8]">
              <iconify-icon icon="lucide:pencil" width="20" />
            </div>
            <div>
              <h2 id="edit-task-title-heading" className="text-[17px] sm:text-[18px] font-bold text-white tracking-tight">Edit Task</h2>
              <p className="text-[12.5px] sm:text-[13px] text-textMuted mt-0.5">
                Update task title, due date, subject, or priority.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={close}
            aria-label="Close edit task modal"
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-[#303034] bg-[#171719] text-zinc-400 hover:text-white hover:bg-[#232326] transition-colors focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none shrink-0 min-w-[44px] min-h-[44px]"
          >
            <iconify-icon icon="lucide:x" width="18" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex flex-col flex-1 min-h-0 overflow-hidden">
          <div className="space-y-4 p-4 sm:px-6 sm:py-5 overflow-y-auto flex-1">
            <div>
              <label htmlFor="edit-task-title-input" className="block text-[12px] font-bold uppercase tracking-wider text-zinc-400 mb-2">
                Task Title
              </label>
              <input
                id="edit-task-title-input"
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#171719] border border-borderPanel text-white text-[14px] focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-white/10 transition-colors"
                placeholder="e.g. Complete Exercises 1-4"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label htmlFor="edit-task-subject-select" className="block text-[12px] font-bold uppercase tracking-wider text-zinc-400 mb-2">
                  Subject
                </label>
                <select
                  id="edit-task-subject-select"
                  value={subjectId}
                  onChange={(e) => setSubjectId(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[#171719] border border-borderPanel text-white text-[14px] focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-white/10 transition-colors"
                >
                  <option value="">No subject</option>
                  {subjects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select>
              </div>

              <div>
                <label htmlFor="edit-task-due-date" className="block text-[12px] font-bold uppercase tracking-wider text-zinc-400 mb-2">
                  Due Date
                </label>
                <input
                  id="edit-task-due-date"
                  type="date"
                  required
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-[#171719] border border-borderPanel text-white text-[14px] focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-white/10 transition-colors [color-scheme:dark]"
                />
              </div>
            </div>

            <div>
              <span className="block text-[12px] font-bold uppercase tracking-wider text-zinc-400 mb-2">
                Priority
              </span>
              <div className="grid grid-cols-3 gap-3" role="radiogroup" aria-label="Priority">
                {(['High', 'Medium', 'Low'] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    role="radio"
                    aria-checked={priority === p}
                    onClick={() => setPriority(p)}
                    className={`py-2 rounded-xl text-[13px] font-bold border transition-all focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none ${
                      priority === p
                        ? p === 'High'
                          ? 'bg-red-500/20 text-red-400 border-red-500/40 shadow-sm'
                          : p === 'Medium'
                          ? 'bg-amber-500/20 text-amber-400 border-amber-500/40 shadow-sm'
                          : 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40 shadow-sm'
                        : 'bg-[#171719] text-zinc-400 border-borderPanel hover:text-white'
                    }`}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label htmlFor="edit-task-description" className="block text-[12px] font-bold uppercase tracking-wider text-zinc-400 mb-2">
                Description
              </label>
              <textarea
                id="edit-task-description"
                rows={3}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl bg-[#171719] border border-borderPanel text-white text-[14px] focus:outline-none focus:border-zinc-400 focus:ring-1 focus:ring-white/10 transition-colors resize-none"
                placeholder="Add notes or task instructions..."
              />
            </div>
            <button type="button" disabled={saving} className="text-sm font-semibold text-zinc-300 underline underline-offset-4 hover:text-white"
              onClick={() => {
                const draft = readDraft();
                if (draft) onEditSubtasks(draft);
              }}>
              Edit subtasks
            </button>
          </div>

          {error && <p role="alert" className="px-4 pb-3 text-sm text-rose-300 sm:px-6">{error}</p>}

          {/* Footer */}
          <div className="flex flex-col-reverse sm:flex-row sm:items-center justify-end gap-2.5 sm:gap-3 border-t border-borderPanel p-4 sm:px-6 sm:py-4 bg-[#141416]/50 shrink-0">
            <button
              type="button"
              onClick={close}
              className="w-full sm:w-auto px-5 py-2.5 rounded-xl border border-borderPanel bg-[#171719] text-[13px] font-bold text-zinc-300 hover:text-white hover:bg-[#232326] transition-colors text-center cursor-pointer focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-white text-[13px] font-bold text-black hover:bg-zinc-200 transition-colors shadow-sm text-center cursor-pointer focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
            >
              {saving ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </form>
      </section>
    </div>
    </Dialog>
  );
};
