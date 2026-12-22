'use client';

import { useState } from 'react';
import { Plus, X } from 'lucide-react';
import { AdminDropdown } from './AdminDropdown';
import type { AdminUserMemory, TutorDepth, TutorLanguage } from './AdminUserDetailView';

const CARD_CLS =
  'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';

const SECTION_HEADING_CLS =
  'text-[26px] sm:text-[28px] font-extrabold tracking-[-0.025em] text-white leading-tight';

const CUSTOM_SUBJECT_SENTINEL = '__custom__';

export interface MemoryEntryDraft {
  readonly topic: string;
  readonly detail: string;
  readonly subject: string;
}

export interface AdminUserMemorySectionProps {
  readonly availableSubjects: readonly string[];
  readonly editMemory: AdminUserMemory;
  readonly setEditMemory: (
    updater: AdminUserMemory | ((prev: AdminUserMemory) => AdminUserMemory),
  ) => void;
  readonly confirmAction: 'clear_memory' | 'sign_out' | 'delete_account' | null;
  readonly setConfirmAction: (next: 'clear_memory' | 'sign_out' | 'delete_account' | null) => void;
  readonly confirmRemoveId: string | null;
  readonly setConfirmRemoveId: (next: string | null) => void;
  readonly addingMemory: boolean;
  readonly setAddingMemory: (updater: boolean | ((prev: boolean) => boolean)) => void;
  readonly newMemoryDraft: MemoryEntryDraft;
  readonly setNewMemoryDraft: (
    updater: MemoryEntryDraft | ((prev: MemoryEntryDraft) => MemoryEntryDraft),
  ) => void;
  readonly editingEntryId: string | null;
  readonly setEditingEntryId: (next: string | null) => void;
  readonly entryDraft: MemoryEntryDraft;
  readonly setEntryDraft: (
    updater: MemoryEntryDraft | ((prev: MemoryEntryDraft) => MemoryEntryDraft),
  ) => void;
  readonly onClearAllMemory: () => void;
  readonly onAddMemory: () => void;
  readonly onApplyEntryEdit: (entryId: string) => void;
  readonly onRemoveMemory: (entryId: string) => void;
}

interface NoteComposerProps {
  readonly title: string;
  readonly submitLabel: string;
  readonly availableSubjects: readonly string[];
  readonly draft: MemoryEntryDraft;
  readonly onChangeDraft: (
    updater: MemoryEntryDraft | ((prev: MemoryEntryDraft) => MemoryEntryDraft),
  ) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

function MemoryNoteComposer({
  title,
  submitLabel,
  availableSubjects,
  draft,
  onChangeDraft,
  onCancel,
  onSubmit,
}: NoteComposerProps) {
  const trimmedSubject = draft.subject.trim();
  const isAllSubjects = !trimmedSubject || trimmedSubject.toLowerCase() === 'all subjects';
  const matchedSubject = availableSubjects.find(
    s => s.toLowerCase() === trimmedSubject.toLowerCase(),
  );
  const [customMode, setCustomMode] = useState(!isAllSubjects && !matchedSubject);

  const dropdownValue = customMode
    ? CUSTOM_SUBJECT_SENTINEL
    : isAllSubjects
      ? 'All subjects'
      : (matchedSubject ?? CUSTOM_SUBJECT_SENTINEL);

  const subjectDropdownOptions = [
    { value: 'All subjects', label: 'All subjects' },
    ...availableSubjects.map(subj => ({ value: subj, label: subj })),
    { value: CUSTOM_SUBJECT_SENTINEL, label: 'Custom subject…' },
  ];

  return (
    <div
      className="px-7 py-5 border-b border-white/[0.10] bg-[#040407] space-y-3.5"
      onKeyDown={e => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          onSubmit();
        }
      }}
    >
      {/* Row 1: Topic + Single Clean Subject Selector (All subjects / User subjects / Custom) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 items-center">
        <input
          type="text"
          value={draft.topic}
          onChange={e => onChangeDraft(p => ({ ...p, topic: e.target.value }))}
          placeholder="Topic (e.g. Hint style)"
          aria-label={`${title} topic`}
          className="lg:col-span-6 h-12 rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[16.5px] font-bold text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none"
        />

        <div className="lg:col-span-6">
          <AdminDropdown
            ariaLabel="Subject"
            value={dropdownValue}
            onChange={v => {
              if (v === CUSTOM_SUBJECT_SENTINEL) {
                setCustomMode(true);
                onChangeDraft(p => ({
                  ...p,
                  subject: isAllSubjects || matchedSubject ? '' : p.subject,
                }));
              } else {
                setCustomMode(false);
                onChangeDraft(p => ({ ...p, subject: v }));
              }
            }}
            fullWidth
            roundedClass="rounded-xl"
            options={subjectDropdownOptions}
          />
        </div>
      </div>

      {customMode && (
        <input
          type="text"
          value={draft.subject === 'All subjects' ? '' : draft.subject}
          onChange={e => onChangeDraft(p => ({ ...p, subject: e.target.value }))}
          placeholder="Custom subject or chapter (e.g. Chapter 4 · ODEs)"
          aria-label="Custom subject"
          className="w-full h-12 rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[16.5px] font-semibold text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none"
        />
      )}

      {/* Row 2: Spacious Multi-Line Textarea */}
      <textarea
        rows={3}
        value={draft.detail}
        onChange={e => onChangeDraft(p => ({ ...p, detail: e.target.value }))}
        placeholder="What should the AI remember?"
        aria-label={`${title} detail`}
        className="w-full rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-3 text-[16.5px] font-medium text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none leading-relaxed resize-y"
      />

      {/* Minimalist Actions Row */}
      <div className="flex items-center justify-end gap-2.5">
        <button
          type="button"
          onClick={onCancel}
          className="h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] px-4 text-[15px] font-bold text-zinc-200 hover:text-white transition-colors cursor-pointer"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onSubmit}
          className="h-10 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15px] font-extrabold text-black transition-colors cursor-pointer"
        >
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

export function AdminUserMemorySection({
  availableSubjects,
  editMemory,
  setEditMemory,
  confirmAction,
  setConfirmAction,
  confirmRemoveId,
  setConfirmRemoveId,
  addingMemory,
  setAddingMemory,
  newMemoryDraft,
  setNewMemoryDraft,
  editingEntryId,
  setEditingEntryId,
  entryDraft,
  setEntryDraft,
  onClearAllMemory,
  onAddMemory,
  onApplyEntryEdit,
  onRemoveMemory,
}: AdminUserMemorySectionProps) {
  const noteCount = editMemory.entries.length;

  return (
    <div className="space-y-9">
      {/* ==================== 1. AI MEMORY & SAVED NOTES ==================== */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h2 className={SECTION_HEADING_CLS}>AI Memory</h2>
          <span
            className={`text-[18px] font-bold font-num ${
              editMemory.enabled ? 'text-emerald-400' : 'text-red-400'
            }`}
          >
            {editMemory.enabled
              ? `${noteCount} saved ${noteCount === 1 ? 'note' : 'notes'}`
              : 'Off'}
          </span>
        </div>

        {/* Memory Power Bar */}
        <div className={`${CARD_CLS} px-7 py-5 flex flex-wrap items-center justify-between gap-4`}>
          <div className="space-y-0.5">
            <div className="text-[19px] font-extrabold text-white">Memory Status</div>
            <div
              className={`text-[16px] font-bold ${
                editMemory.enabled ? 'text-emerald-400' : 'text-red-400'
              }`}
            >
              {editMemory.enabled ? 'Enabled — AI learns across chats' : 'Off — new chats start fresh'}
            </div>
          </div>

          <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
            <button
              type="button"
              onClick={() => {
                setConfirmAction(null);
                setEditMemory(p => ({ ...p, enabled: true }));
              }}
              className={`px-5 py-2.5 rounded-lg text-[16px] font-extrabold transition-colors cursor-pointer ${
                editMemory.enabled ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
              }`}
            >
              Enabled
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmAction(null);
                setEditMemory(p => ({ ...p, enabled: false }));
              }}
              className={`px-5 py-2.5 rounded-lg text-[16px] font-extrabold transition-colors cursor-pointer ${
                !editMemory.enabled ? 'bg-red-500/25 text-red-300' : 'text-zinc-300 hover:text-white'
              }`}
            >
              Off
            </button>
          </div>
        </div>

        {/* Saved Notes Panel */}
        {editMemory.enabled && (
          <div className={CARD_CLS}>
            {/* Toolbar Header */}
            <div className="px-7 py-4 bg-[#09090D] border-b border-white/[0.09] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-baseline gap-3">
                <span className="text-[18px] font-extrabold text-white">What the AI Remembers</span>
                <span className="text-[16px] font-bold font-num text-zinc-300">{noteCount}</span>
              </div>

              <div className="flex flex-wrap items-center gap-3 shrink-0">
                {noteCount > 0 &&
                  (confirmAction === 'clear_memory' ? (
                    <div className="inline-flex items-center gap-2.5">
                      <button
                        type="button"
                        onClick={onClearAllMemory}
                        className="h-10 rounded-xl border border-red-400/55 bg-red-500/25 px-4 text-[15px] font-extrabold text-red-100 cursor-pointer"
                      >
                        Confirm Clear
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmAction(null)}
                        className="text-[15px] font-bold text-zinc-200 hover:text-white cursor-pointer px-1"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmAction('clear_memory')}
                      className="h-10 rounded-xl border border-red-400/35 bg-red-500/10 hover:bg-red-500/20 px-4 text-[15px] font-extrabold text-red-300 transition-colors cursor-pointer"
                    >
                      Clear All
                    </button>
                  ))}

                <button
                  type="button"
                  onClick={() => {
                    setAddingMemory(p => !p);
                    setEditingEntryId(null);
                    setConfirmRemoveId(null);
                  }}
                  className="inline-flex items-center gap-2 h-10 rounded-xl bg-white hover:bg-zinc-200 px-4 text-[15.5px] font-extrabold text-black transition-colors cursor-pointer"
                >
                  {addingMemory ? <X className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                  <span>{addingMemory ? 'Close' : 'Add Note'}</span>
                </button>
              </div>
            </div>

            {/* Spacious Add Note Composer */}
            {addingMemory && (
              <MemoryNoteComposer
                key="add-memory-note"
                title="New Memory Note"
                submitLabel="Save Note"
                availableSubjects={availableSubjects}
                draft={newMemoryDraft}
                onChangeDraft={setNewMemoryDraft}
                onCancel={() => setAddingMemory(false)}
                onSubmit={onAddMemory}
              />
            )}

            {/* Clean Airy Notes Rows */}
            <div className="divide-y divide-white/[0.08]">
              {noteCount === 0 ? (
                <div className="px-7 py-8 text-center text-[17px] font-semibold text-zinc-200">
                  No saved memory notes yet.
                </div>
              ) : (
                editMemory.entries.map(entry => {
                  if (editingEntryId === entry.id) {
                    return (
                      <MemoryNoteComposer
                        key={`edit-${entry.id}`}
                        title="Edit Memory Note"
                        submitLabel="Apply Changes"
                        availableSubjects={availableSubjects}
                        draft={entryDraft}
                        onChangeDraft={setEntryDraft}
                        onCancel={() => setEditingEntryId(null)}
                        onSubmit={() => onApplyEntryEdit(entry.id)}
                      />
                    );
                  }

                  return (
                    <div
                      key={entry.id}
                      className="px-7 py-5 flex flex-wrap items-center justify-between gap-4 hover:bg-white/[0.02] transition-colors"
                    >
                      <div className="space-y-1.5 min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2.5">
                          <span className="text-[18.5px] font-extrabold text-white">{entry.topic}</span>
                          <span className="rounded-lg border border-white/[0.13] bg-white/[0.05] px-2.5 py-0.5 text-[14px] font-bold text-zinc-200">
                            {entry.subject}
                          </span>
                          <span className="text-[14.5px] font-bold font-num text-zinc-300">
                            {entry.updatedAt}
                          </span>
                        </div>
                        <div className="text-[16.5px] font-medium text-zinc-100 leading-relaxed">
                          {entry.detail}
                        </div>
                      </div>

                      <div className="shrink-0">
                        {confirmRemoveId === entry.id ? (
                          <div className="inline-flex items-center gap-2.5">
                            <button
                              type="button"
                              onClick={() => onRemoveMemory(entry.id)}
                              className="h-10 rounded-xl border border-red-400/55 bg-red-500/25 px-4 text-[15px] font-extrabold text-red-100 cursor-pointer"
                            >
                              Remove
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRemoveId(null)}
                              className="text-[15px] font-bold text-zinc-200 hover:text-white cursor-pointer px-1"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <div className="inline-flex items-center gap-2.5">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingEntryId(entry.id);
                                setConfirmRemoveId(null);
                                setAddingMemory(false);
                                setEntryDraft({
                                  topic: entry.topic,
                                  detail: entry.detail,
                                  subject: entry.subject,
                                });
                              }}
                              className="h-10 rounded-xl border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-4 text-[15px] font-bold text-white transition-colors cursor-pointer"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmRemoveId(entry.id)}
                              className="h-10 rounded-xl border border-white/[0.14] bg-[#000000] hover:border-red-400/45 hover:bg-red-500/15 px-4 text-[15px] font-bold text-red-400 hover:text-red-300 transition-colors cursor-pointer"
                            >
                              Remove
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>

      {/* ==================== 2. TUTOR PREFERENCES (Adaptive Defaults + Textareas) ==================== */}
      {editMemory.enabled && (
        <div className="space-y-4">
          <h2 className={SECTION_HEADING_CLS}>Tutor Preferences</h2>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
            {/* Left 5 cols: Adaptive Language, Answer Style & Grounding */}
            <div className={`${CARD_CLS} lg:col-span-5 p-7 flex flex-col justify-between gap-6`}>
              <div className="space-y-6">
                <div className="space-y-2.5">
                  <label htmlFor="user-mem-lang" className="block text-[17.5px] font-extrabold text-white">
                    Language
                  </label>
                  <AdminDropdown
                    id="user-mem-lang"
                    ariaLabel="Tutor Language"
                    value={editMemory.language}
                    onChange={v => setEditMemory(p => ({ ...p, language: v as TutorLanguage }))}
                    fullWidth
                    roundedClass="rounded-xl"
                    options={[
                      { value: 'auto', label: 'Auto (Match question)' },
                      { value: 'fr', label: 'Français' },
                      { value: 'en', label: 'English' },
                      { value: 'ar', label: 'العربية' },
                    ]}
                  />
                </div>

                <div className="space-y-2.5">
                  <div className="text-[17.5px] font-extrabold text-white">Default Answer Length</div>
                  <div className="grid grid-cols-4 h-12 items-center rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1">
                    {(
                      [
                        { id: 'adaptive', label: 'Auto' },
                        { id: 'concise', label: 'Short' },
                        { id: 'standard', label: 'Balanced' },
                        { id: 'detailed', label: 'Detailed' },
                      ] as readonly { readonly id: TutorDepth; readonly label: string }[]
                    ).map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setEditMemory(p => ({ ...p, depth: opt.id }))}
                        className={`h-full rounded-lg text-[14.5px] font-extrabold transition-colors cursor-pointer ${
                          editMemory.depth === opt.id
                            ? 'bg-white text-black'
                            : 'text-zinc-200 hover:text-white'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="pt-5 border-t border-white/[0.08] flex items-center justify-between gap-4">
                <div>
                  <div className="text-[18px] font-extrabold text-white">Course Notes First</div>
                  <div
                    className={`text-[15.5px] font-bold mt-0.5 ${
                      editMemory.courseFirst ? 'text-emerald-400' : 'text-zinc-300'
                    }`}
                  >
                    {editMemory.courseFirst ? 'PDFs prioritized' : 'General first'}
                  </div>
                </div>
                <div className="inline-flex rounded-xl border border-white/[0.15] bg-[#000000] p-1 gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => setEditMemory(p => ({ ...p, courseFirst: true }))}
                    className={`px-4 py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                      editMemory.courseFirst ? 'bg-emerald-500/20 text-emerald-300' : 'text-zinc-300 hover:text-white'
                    }`}
                  >
                    On
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditMemory(p => ({ ...p, courseFirst: false }))}
                    className={`px-4 py-2 rounded-lg text-[15px] font-extrabold transition-colors cursor-pointer ${
                      !editMemory.courseFirst ? 'bg-white/[0.14] text-white' : 'text-zinc-300 hover:text-white'
                    }`}
                  >
                    Off
                  </button>
                </div>
              </div>
            </div>

            {/* Right 7 cols: Multi-Line Study Goal & Extra Instructions */}
            <div className={`${CARD_CLS} lg:col-span-7 p-7 flex flex-col justify-between gap-6`}>
              <div className="space-y-2.5">
                <div className="flex items-baseline justify-between gap-2">
                  <label htmlFor="user-mem-goal" className="block text-[17.5px] font-extrabold text-white">
                    Study Goal
                  </label>
                  {editMemory.studyGoal.length > 0 && (
                    <span className="text-[14.5px] font-bold font-num text-zinc-300">
                      {editMemory.studyGoal.length} / 400
                    </span>
                  )}
                </div>
                <textarea
                  id="user-mem-goal"
                  rows={2}
                  maxLength={400}
                  value={editMemory.studyGoal}
                  onChange={e => setEditMemory(p => ({ ...p, studyGoal: e.target.value }))}
                  placeholder="e.g. Prepare for Analysis II & Linear ODE exams"
                  className="w-full rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-3.5 text-[17px] font-semibold text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none leading-relaxed resize-y"
                />
              </div>

              <div className="space-y-2.5 flex-1 flex flex-col">
                <div className="flex items-baseline justify-between gap-2">
                  <label htmlFor="user-mem-note" className="block text-[17.5px] font-extrabold text-white">
                    Extra Instructions
                  </label>
                  {editMemory.studyNotes.length > 0 && (
                    <span className="text-[14.5px] font-bold font-num text-zinc-300">
                      {editMemory.studyNotes.length} / 1200
                    </span>
                  )}
                </div>
                <textarea
                  id="user-mem-note"
                  rows={4}
                  maxLength={1200}
                  value={editMemory.studyNotes}
                  onChange={e => setEditMemory(p => ({ ...p, studyNotes: e.target.value }))}
                  placeholder="e.g. Clear, concise walkthroughs with exact references to course theorems and SI units..."
                  className="w-full flex-1 rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-3.5 text-[17px] font-medium text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none leading-relaxed resize-y"
                />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
