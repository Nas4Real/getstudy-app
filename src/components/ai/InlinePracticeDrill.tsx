'use client';

import { useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type { PracticeDrillQuestion } from '@/lib/workspace/assistant';
import { RichMathText } from '../common/LatexMath';
import { FOCUS_RING } from '../common/uiTokens';

interface InlinePracticeDrillProps {
  readonly focusTopic: string;
  readonly questions: readonly PracticeDrillQuestion[];
}

const DIFFICULTY_STYLES: Readonly<Record<PracticeDrillQuestion['difficulty'], string>> = {
  core: 'text-emerald-400',
  exam: 'text-amber-300',
  challenge: 'text-rose-400',
};

const DIFFICULTY_LABELS: Readonly<Record<PracticeDrillQuestion['difficulty'], string>> = {
  core: 'Core',
  exam: 'Exam',
  challenge: 'Challenge',
};

export function InlinePracticeDrill({ focusTopic, questions }: InlinePracticeDrillProps) {
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());

  if (questions.length === 0) return null;

  function toggleReveal(id: string) {
    setRevealedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div className="mt-5 border-t border-b border-white/[0.14] py-5 space-y-5">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[14.5px] font-bold uppercase tracking-[0.06em] text-zinc-300 truncate">
          Practice Drill · {focusTopic}
        </span>
        <span className="text-[14px] font-space font-semibold text-zinc-400 tabular-nums shrink-0">
          {questions.length} {questions.length === 1 ? 'question' : 'questions'}
        </span>
      </div>

      <div className="divide-y divide-white/[0.08]">
        {questions.map((q, idx) => {
          const isOpen = revealedIds.has(q.id);
          const label = DIFFICULTY_LABELS[q.difficulty] ?? 'Core';
          return (
            <div key={q.id} className={idx > 0 ? 'pt-5 pb-1 space-y-3' : 'pb-5 space-y-3'}>
              <div className="flex items-start justify-between gap-4">
                <p dir="auto" className="text-[17.5px] sm:text-[18px] font-semibold text-white leading-relaxed">
                  <span className="font-space font-bold text-zinc-400 mr-2.5 tabular-nums">
                    {String(idx + 1).padStart(2, '0')}
                  </span>
                  <RichMathText text={q.prompt} />
                </p>
                <span
                  className={`text-[13.5px] font-bold uppercase tracking-[0.06em] shrink-0 pt-1 ${
                    DIFFICULTY_STYLES[q.difficulty] ?? DIFFICULTY_STYLES.core
                  }`}
                >
                  {label}
                </span>
              </div>

              <button
                type="button"
                aria-expanded={isOpen}
                onClick={() => toggleReveal(q.id)}
                className={`inline-flex items-center gap-1.5 text-[15px] font-bold text-zinc-200 hover:text-white transition-colors cursor-pointer rounded py-0.5 ${FOCUS_RING}`}
              >
                {isOpen ? (
                  <>
                    <ChevronUp className="w-4 h-4" aria-hidden="true" />
                    <span>Hide answer</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="w-4 h-4" aria-hidden="true" />
                    <span>Show answer</span>
                  </>
                )}
              </button>

              {isOpen && (
                <div
                  dir="auto"
                  className="border-l-2 border-white/25 pl-4 py-1 text-[16px] sm:text-[16.5px] text-zinc-200 leading-[1.7] whitespace-pre-line"
                >
                  <RichMathText text={q.answerGuide} />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
