import React, { useEffect, useRef, useState } from 'react';
import { Check, Plus, X } from 'lucide-react';
import { ModalShell } from '../common/ModalShell';
import { AiAssistantInlineHint } from './AiAssistantInlineHint';
import { CLOSE_ICON_BUTTON, FOCUS_RING, PRIMARY_PILL, SECONDARY_PILL } from '../common/uiTokens';
import type { FlashcardItem } from '../../types';
import {
  GENERAL_DECK_COLOR,
  GENERAL_DECK_ID,
  GENERAL_DECK_NAME,
  type FlashcardDraftInput,
} from '@/lib/workspace/flashcards';

interface NewFlashcardModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (card: FlashcardDraftInput) => Promise<boolean>;
  subjects: { id: string; name: string; color: string }[];
  initialCard?: FlashcardItem | null;
  defaultDeckId?: string;
}

export const NewFlashcardModal: React.FC<NewFlashcardModalProps> = ({
  isOpen,
  onClose,
  onSubmit,
  subjects,
  initialCard = null,
  defaultDeckId,
}) => {
  const decks = [{ id: GENERAL_DECK_ID, name: GENERAL_DECK_NAME, color: GENERAL_DECK_COLOR }, ...subjects];
  const isEditing = Boolean(initialCard);
  const initialDeckId = initialCard?.deckId ?? defaultDeckId ?? GENERAL_DECK_ID;
  const resolvedInitialDeckId = decks.some((d) => d.id === initialDeckId) ? initialDeckId : GENERAL_DECK_ID;

  const [selectedDeckId, setSelectedDeckId] = useState(resolvedInitialDeckId);
  const [front, setFront] = useState(initialCard?.front ?? '');
  const [back, setBack] = useState(initialCard?.back ?? '');
  const [formula, setFormula] = useState(initialCard?.formula ?? '');
  const [tag, setTag] = useState(initialCard?.tags?.join(', ') ?? '');
  const [isSaving, setIsSaving] = useState(false);
  const savingRef = useRef(false);
  const syncKey = isOpen ? `${initialCard?.id ?? 'new'}:${resolvedInitialDeckId}` : 'closed';
  const [prevSyncKey, setPrevSyncKey] = useState(syncKey);

  if (prevSyncKey !== syncKey) {
    setPrevSyncKey(syncKey);
    if (isOpen) {
      setSelectedDeckId(resolvedInitialDeckId);
      setFront(initialCard?.front ?? '');
      setBack(initialCard?.back ?? '');
      setFormula(initialCard?.formula ?? '');
      setTag(initialCard?.tags?.join(', ') ?? '');
      setIsSaving(false);
    }
  }

  useEffect(() => {
    if (isOpen) {
      savingRef.current = false;
    }
  }, [isOpen, initialCard, resolvedInitialDeckId]);

  if (!isOpen) return null;

  const currentDeck = decks.find((d) => d.id === selectedDeckId) || decks[0];

  const handleRequestClose = () => {
    if (!savingRef.current) onClose();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingRef.current || !front.trim() || !back.trim()) return;

    savingRef.current = true;
    setIsSaving(true);
    try {
      const saved = await onSubmit({
        deckId: currentDeck.id,
        front: front.trim(),
        back: back.trim(),
        formula: formula.trim() || undefined,
        chapterNumber: initialCard?.chapterNumber,
        tags: tag.trim() ? tag.split(',').map((t) => t.trim()).filter(Boolean) : ['Active Recall'],
      });
      if (!saved) return;
      setFront('');
      setBack('');
      setFormula('');
      setTag('');
      onClose();
    } finally {
      savingRef.current = false;
      setIsSaving(false);
    }
  };

  return (
    <ModalShell
      label={isEditing ? 'Edit Flashcard' : 'New Flashcard'}
      titleId="new-flashcard-dialog-title"
      onClose={handleRequestClose}
      maxWidthClass="max-w-lg"
      bodyClassName="flex-1 overflow-y-auto flex flex-col min-h-0"
      header={
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11.5px] font-bold bg-white/[0.05] border border-white/[0.12] text-white/90">
                <span className="w-2 h-2 rounded-full" style={{ backgroundColor: currentDeck.color }} />
                {currentDeck.name} Deck
              </span>
              <span className="text-[11.5px] font-medium text-white/55 bg-white/[0.04] px-2.5 py-1 rounded-full border border-white/[0.08]">
                Active Recall
              </span>
            </div>
            <button
              type="button"
              disabled={isSaving}
              onClick={handleRequestClose}
              className={`${CLOSE_ICON_BUTTON} -mr-1`}
              title="Close (Esc)"
              aria-label="Close modal"
            >
              <X className="w-[18px] h-[18px]" aria-hidden="true" />
            </button>
          </div>
          <div>
            <h2
              id="new-flashcard-dialog-title"
              className="text-[20px] sm:text-[22px] font-extrabold text-white tracking-[-0.025em] leading-[1.2]"
            >
              {isEditing ? 'Edit Flashcard' : 'Create New Flashcard'}
            </h2>
            <p className="mt-1 text-[13px] text-white/60">
              {isEditing
                ? 'Update the prompt, answer, formula, or deck assignment.'
                : 'Add a concept, formula, or exam theorem for spaced repetition practice.'}
            </p>
          </div>
        </div>
      }
      beforeFooter={
        !isEditing ? (
          <AiAssistantInlineHint
            prefix="You can also create flashcards by talking to the"
            onNavigate={handleRequestClose}
          />
        ) : undefined
      }
      footer={
        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            disabled={isSaving}
            onClick={handleRequestClose}
            className={`${SECONDARY_PILL} px-4 py-2`}
          >
            Cancel
          </button>
          <button
            type="submit"
            form="new-flashcard-form"
            disabled={isSaving}
            className={`${PRIMARY_PILL} px-5 py-2`}
          >
            {isEditing ? (
              <Check className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
            ) : (
              <Plus className="w-4 h-4 stroke-[2.5]" aria-hidden="true" />
            )}
            <span>{isSaving ? 'Saving…' : isEditing ? 'Save Changes' : 'Save Flashcard'}</span>
          </button>
        </div>
      }
    >
      <form id="new-flashcard-form" onSubmit={handleSubmit} className="px-6 py-5 flex flex-col gap-4">
        <div>
          <label className="block text-[11.5px] font-bold uppercase tracking-[0.08em] text-white/50 mb-2">
            Target Deck / Subject
          </label>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {decks.map((deck) => {
              const isSelected = deck.id === selectedDeckId;
              return (
                <button
                  key={deck.id}
                  type="button"
                  disabled={isSaving}
                  onClick={() => setSelectedDeckId(deck.id)}
                  className={`h-9 rounded-xl border text-[12.5px] font-bold flex items-center justify-center gap-2 px-2.5 transition-colors cursor-pointer disabled:opacity-50 ${FOCUS_RING} ${
                    isSelected
                      ? 'border-white/40 text-white bg-white/[0.12]'
                      : 'border-white/[0.12] bg-[#000000] text-white/60 hover:text-white hover:border-white/[0.22]'
                  }`}
                >
                  <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: deck.color }} />
                  <span className="truncate">{deck.name}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <label htmlFor="card-front" className="block text-[11.5px] font-bold uppercase tracking-[0.08em] text-white/50 mb-2">
            Front: Question / Prompt <span className="text-red-400">*</span>
          </label>
          <textarea
            id="card-front"
            rows={3}
            required
            maxLength={2000}
            disabled={isSaving}
            value={front}
            onChange={(e) => setFront(e.target.value)}
            placeholder="e.g. Riemann convergence test for improper integrals"
            className="w-full rounded-xl bg-[#000000] border border-white/[0.14] focus:border-white/35 p-3 text-[13.5px] text-white placeholder:text-white/40 transition-colors resize-none disabled:opacity-60"
          />
        </div>

        <div>
          <label htmlFor="card-back" className="block text-[11.5px] font-bold uppercase tracking-[0.08em] text-white/50 mb-2">
            Back: Answer / Solution <span className="text-red-400">*</span>
          </label>
          <textarea
            id="card-back"
            rows={4}
            required
            maxLength={4000}
            disabled={isSaving}
            value={back}
            onChange={(e) => setBack(e.target.value)}
            placeholder="e.g. The integral ∫[1, +∞] 1/x^α dx converges if and only if α > 1."
            className="w-full rounded-xl bg-[#000000] border border-white/[0.14] focus:border-white/35 p-3 text-[13.5px] text-white placeholder:text-white/40 transition-colors resize-none disabled:opacity-60"
          />
        </div>

        <div>
          <label htmlFor="card-formula" className="block text-[11.5px] font-bold uppercase tracking-[0.08em] text-white/50 mb-2">
            Key Formula / Hint (Optional)
          </label>
          <input
            id="card-formula"
            type="text"
            maxLength={500}
            disabled={isSaving}
            value={formula}
            onChange={(e) => setFormula(e.target.value)}
            placeholder="e.g. \int_1^{\infty} \frac{1}{t^\alpha}\,dt < \infty \iff \alpha > 1"
            className="w-full rounded-xl bg-[#000000] border border-white/[0.14] focus:border-white/35 px-3.5 py-2.5 text-[13px] font-mono text-white placeholder:text-white/40 transition-colors disabled:opacity-60"
          />
        </div>

        <div>
          <label htmlFor="card-tags" className="block text-[11.5px] font-bold uppercase tracking-[0.08em] text-white/50 mb-2">
            Tags (Comma separated)
          </label>
          <input
            id="card-tags"
            type="text"
            disabled={isSaving}
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            placeholder="e.g. Integration, Exam, Formula"
            className="w-full rounded-xl bg-[#000000] border border-white/[0.14] focus:border-white/35 px-3.5 py-2.5 text-[13px] text-white placeholder:text-white/40 transition-colors disabled:opacity-60"
          />
        </div>
      </form>
    </ModalShell>
  );
};
