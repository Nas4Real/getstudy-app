import React, { useState, useEffect, useRef } from 'react';
import {
  X,
  Plus,
  Undo2,
  Clock,
  MapPin,
  User,
  Check,
  Trash2,
  Pencil,
} from 'lucide-react';
import { Dialog } from '../common/Dialog';
import { useWorkspace } from '../workspace/WorkspaceContext';
import type { SessionData } from '../../types';

interface SessionDetailsModalProps {
  isOpen: boolean;
  session: SessionData | null;
  onClose: () => void;
  onEdit: (session?: SessionData) => void;
  onDelete: () => void;
  deleteLabel?: string;
  extraActions?: React.ReactNode;
}

export const SessionDetailsModal: React.FC<SessionDetailsModalProps> = ({
  isOpen,
  session,
  onClose,
  onEdit,
  onDelete,
  deleteLabel = 'Delete',
  extraActions,
}) => {
  const { user, notify } = useWorkspace();
  const key = 'getstudy:session-notes:' + user.id + ':' + session?.id;
  const [notes, setNotes] = useState<string[]>([]);
  useEffect(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(key) ?? '[]');
      setNotes(Array.isArray(stored) ? stored.filter(note => typeof note === 'string') : []);
    } catch { setNotes([]); }
  }, [key]);
  function saveNotes(next: string[]) {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setNotes(next);
      return true;
    } catch {
      notify('Could not save notes in this browser.');
      return false;
    }
  }
  const [newNoteText, setNewNoteText] = useState('');
  const [showNoteInput, setShowNoteInput] = useState(false);

  const notesSectionRef = useRef<HTMLDivElement>(null);
  const noteInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setNewNoteText('');
    setShowNoteInput(false);
  }, [session?.id, isOpen]);

  useEffect(() => {
    if (showNoteInput) {
      noteInputRef.current?.focus();
    }
  }, [showNoteInput]);

  if (!isOpen || !session) return null;

  const accent = session.subjectColor || '#38bdf8';
  const canSubmitNote = newNoteText.trim().length > 0;
  const roomLabel = session.room || 'Room TBA';
  const instructorLabel = session.professor || 'Professor not set';
  const descriptionText =
    session.description || 'No description added.';

  const statusText =
    session.status === 'current'
      ? 'In progress'
      : session.status === 'past'
      ? 'Completed'
      : 'Upcoming';

  const statusColorClass =
    session.status === 'current'
      ? 'text-emerald-400 font-semibold'
      : session.status === 'upcoming'
      ? 'text-amber-300 font-semibold'
      : 'text-zinc-400 font-semibold';

  const handleCancelAddNote = () => {
    setNewNoteText('');
    setShowNoteInput(false);
  };

  const handleNoteSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newNoteText.trim();
    if (!trimmed) return;
    if (!saveNotes([...notes, trimmed])) return;
    setNewNoteText('');
    setShowNoteInput(false);
  };

  return (
    <Dialog label="Session details" onClose={onClose}>
      <div
        style={LANDING_SANS_STYLE}
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/85"
        onClick={onClose}
      >
        <section
          tabIndex={-1}
          data-autofocus
          style={MODAL_CONTAIN_STYLE}
          onClick={(e) => e.stopPropagation()}
          className="relative w-full max-w-[600px] rounded-2xl bg-[#060609] border border-white/[0.08] shadow-[0_24px_60px_-15px_rgba(0,0,0,0.95),inset_0_1px_0_0_rgba(255,255,255,0.05)] overflow-hidden flex flex-col max-h-[86vh] text-left outline-none focus:outline-none focus-visible:outline-none animate-in fade-in zoom-in-[0.98] duration-100"
        >
          {/* Clean Stack Header */}
          <div className="px-6 sm:px-8 pt-6 pb-4 bg-[#000000] border-b border-white/[0.06]">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <h2 className="text-[24px] sm:text-[26px] font-extrabold text-white tracking-[-0.025em] leading-[1.15]">
                  {session.title}
                </h2>
                <div className="flex items-center flex-wrap gap-x-2 gap-y-1 mt-2 text-[14px]">
                  <span className="font-bold" style={{ color: accent }}>
                    {session.type}
                  </span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span className={statusColorClass}>{statusText}</span>
                  <span className="text-zinc-600" aria-hidden="true">·</span>
                  <span
                    style={LANDING_NUMERAL_STYLE}
                    className="font-semibold text-zinc-400 tabular-nums"
                  >
                    {session.date}
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="Close session popup"
                className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors cursor-pointer shrink-0 bg-[#060609] border border-white/[0.08] text-zinc-400 hover:text-white hover:bg-white/[0.06] hover:border-white/[0.16] ${FOCUS_RING}`}
              >
                <X className="w-[18px] h-[18px]" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Body */}
          <div className="px-6 sm:px-8 py-5 flex-1 overflow-y-auto overscroll-contain flex flex-col gap-5">
            {/* Inline Strip Metadata + Concise Overview */}
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[14px] font-semibold text-zinc-200">
                <span
                  style={LANDING_NUMERAL_STYLE}
                  className="inline-flex items-center gap-1.5 whitespace-nowrap tabular-nums"
                >
                  <Clock className="w-3.5 h-3.5 text-zinc-500 shrink-0" aria-hidden="true" />
                  <span>{session.time}</span>
                </span>
                <span className="text-zinc-700 hidden sm:inline" aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                  <MapPin className="w-3.5 h-3.5 text-zinc-500 shrink-0" aria-hidden="true" />
                  <span>{roomLabel}</span>
                </span>
                <span className="text-zinc-700 hidden sm:inline" aria-hidden="true">·</span>
                <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                  <User className="w-3.5 h-3.5 text-zinc-500 shrink-0" aria-hidden="true" />
                  <span>{instructorLabel}</span>
                </span>
              </div>

              <p className="text-[15px] text-zinc-300 leading-[1.6] font-normal">
                {descriptionText}
              </p>
            </div>

            {/* Notes Section — Clean Borderless Numbered Rows */}
            <div ref={notesSectionRef} className="pt-5 border-t border-white/[0.06] flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[20px] sm:text-[21px] font-extrabold text-white tracking-[-0.02em] leading-tight">
                  Notes on this device
                </h3>

                {showNoteInput ? (
                  <button
                    type="button"
                    onClick={handleCancelAddNote}
                    aria-label="Undo adding note"
                    title="Undo (Esc)"
                    className={`w-8 h-8 rounded-full bg-red-500/[0.12] border border-red-500/30 text-red-400 hover:bg-red-500/20 hover:border-red-400/50 hover:text-red-300 flex items-center justify-center transition-colors cursor-pointer shrink-0 ${FOCUS_RING}`}
                  >
                    <Undo2 className="w-4 h-4" aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setShowNoteInput(true)}
                    className={`inline-flex items-center gap-1.5 h-8 px-2.5 -mr-2 rounded-lg text-zinc-300 hover:text-white hover:bg-white/[0.06] text-[14px] font-semibold transition-colors cursor-pointer ${FOCUS_RING}`}
                  >
                    <Plus className="w-4 h-4" aria-hidden="true" />
                    <span>Add note</span>
                  </button>
                )}
              </div>

              <div className="flex flex-col gap-3">
                {notes.length > 0 ? (
                  <div className="divide-y divide-white/[0.06]">
                    {notes.map((note, idx) => (
                      <div
                        key={`${session.title}-row-note-${idx}`}
                        className="group py-3.5 px-1 first:pt-2 last:pb-1 flex items-start justify-between gap-3.5"
                      >
                        <div className="flex items-start gap-3.5 min-w-0 flex-1">
                          <span
                            style={LANDING_NUMERAL_STYLE}
                            className="text-[14px] font-semibold text-zinc-500 tabular-nums mt-[3px] shrink-0 select-none"
                          >
                            {String(idx + 1).padStart(2, '0')}
                          </span>
                          <p className="text-[15.5px] leading-[1.6] text-zinc-100 font-medium flex-1">
                            {note}
                          </p>
                        </div>
                        {(
                          <button
                            type="button"
                            onClick={() => saveNotes(notes.filter((_, i) => i !== idx))}
                            aria-label="Remove note"
                            className={`w-7 h-7 -mr-1 -mt-0.5 rounded-lg text-zinc-500 hover:text-white hover:bg-white/[0.08] flex items-center justify-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity cursor-pointer shrink-0 ${FOCUS_RING}`}
                          >
                            <X className="w-[15px] h-[15px]" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="py-2 text-[15px] text-zinc-400 leading-relaxed">
                    No notes for this session yet.
                  </div>
                )}

                {showNoteInput && (
                  <form
                    onSubmit={handleNoteSubmit}
                    className="flex items-center gap-2 rounded-xl bg-[#000000] border border-white/[0.1] focus-within:border-white/25 pl-4 pr-2 py-2 transition-colors"
                  >
                    <input
                      ref={noteInputRef}
                      type="text"
                      value={newNoteText}
                      onChange={(e) => setNewNoteText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          handleCancelAddNote();
                        }
                      }}
                      placeholder="Write a note for this session..."
                      aria-label="Add session note"
                      className="flex-1 h-9 bg-transparent text-[15px] text-white placeholder:text-zinc-500 focus:outline-none caret-white min-w-0"
                    />
                    <button
                      type="submit"
                      disabled={!canSubmitNote}
                      className={`px-4 py-1.5 rounded-full text-[13px] font-bold transition-colors shrink-0 ${FOCUS_RING} ${
                        canSubmitNote
                          ? 'bg-white text-black hover:bg-zinc-200 cursor-pointer'
                          : 'bg-white/10 text-zinc-500 cursor-not-allowed'
                      }`}
                    >
                      Add
                    </button>
                  </form>
                )}
              </div>
            </div>

          </div>

          {/* Footer */}
          <div className="px-6 sm:px-8 py-4 border-t border-white/[0.06] bg-[#000000] flex items-center flex-wrap justify-between gap-3">
            {extraActions}
              <button
                type="button"
                onClick={onDelete}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 -ml-2.5 rounded-lg text-[14px] font-semibold text-white/55 hover:text-red-400 hover:bg-red-500/[0.08] transition-colors cursor-pointer ${FOCUS_RING}`}
              >
                <Trash2 className="w-4 h-4" aria-hidden="true" />
                <span>{deleteLabel}</span>
              </button>

            <div className="flex items-center gap-2.5 shrink-0">
              {onEdit && (
                <button
                  type="button"
                  onClick={() => onEdit(session)}
                  className={`inline-flex items-center gap-1.5 px-4 py-2.5 rounded-full bg-[#060609] hover:bg-white/[0.08] border border-white/[0.14] hover:border-white/30 text-[14px] font-bold text-white transition-colors cursor-pointer ${FOCUS_RING}`}
                >
                  <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Edit</span>
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className={`px-6 py-2.5 rounded-full bg-white hover:bg-zinc-200 active:scale-[0.98] text-black text-[14.5px] font-bold transition-[background-color,transform] duration-100 cursor-pointer ${FOCUS_RING}`}
              >
                Done
              </button>
            </div>
          </div>
        </section>
      </div>
    </Dialog>
  );
};
const LANDING_SANS_STYLE: React.CSSProperties = {
  fontFamily: '"Plus Jakarta Sans", sans-serif',
};

const LANDING_NUMERAL_STYLE: React.CSSProperties = {
  fontFamily: '"Space Grotesk", "Plus Jakarta Sans", sans-serif',
};

const MODAL_CONTAIN_STYLE: React.CSSProperties = {
  contain: 'layout paint style',
};

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 focus-visible:ring-offset-1 focus-visible:ring-offset-[#050507]';
