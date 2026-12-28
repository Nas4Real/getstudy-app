'use client';

import { forwardRef, memo, useImperativeHandle, useRef, useState } from 'react';
import { ArrowUp, FileText, Paperclip, Square, X } from 'lucide-react';
import type { AskSkillOverride } from '@/lib/workspace/assistant';
import { ObsidianSelect, type ObsidianSelectOption } from '../common/ObsidianSelect';
import { FOCUS_RING } from '../common/uiTokens';
import type { Source } from './ChatProvider';

export interface AiChatComposerHandle {
  focus: () => void;
  setText: (value: string) => void;
  clear: () => void;
}

const SKILL_SELECT_OPTIONS: readonly ObsidianSelectOption<AskSkillOverride>[] = [
  { value: 'auto', label: 'Style: Auto' },
  { value: 'exam_rigor_v1', label: 'Exam Rigor' },
  { value: 'guided_hints_v1', label: 'Hints' },
  { value: 'check_work_v1', label: 'Check Work' },
  { value: 'concept_intuition_v1', label: 'Intuition' },
  { value: 'direct_v1', label: 'Direct' },
];

export interface AiChatComposerProps {
  readonly maxWidthClass: string;
  readonly placeholderText: string;
  readonly attachedSource?: Source;
  readonly skillOverride: AskSkillOverride;
  readonly isThinking: boolean;
  readonly attachButtonRef?: React.RefObject<HTMLButtonElement | null>;
  readonly onSkillChange: (next: AskSkillOverride) => void;
  readonly onOpenAttach: () => void;
  readonly onRemoveAttachment: () => void;
  readonly onSend: (question: string) => void;
  readonly onStop: () => void;
}

/**
 * Isolated memoized chat composer owning its own keystroke state so typing in
 * the AI Assistant does not re-render the message thread, KaTeX math blocks,
 * citations, or proposal cards.
 */
export const AiChatComposer = memo(
  forwardRef<AiChatComposerHandle, AiChatComposerProps>(function AiChatComposer(
    {
      maxWidthClass,
      placeholderText,
      attachedSource,
      skillOverride,
      isThinking,
      attachButtonRef,
      onSkillChange,
      onOpenAttach,
      onRemoveAttachment,
      onSend,
      onStop,
    },
    ref,
  ) {
    const attachedFiles = attachedSource ? [attachedSource] : [];
    const [inputText, setInputText] = useState('');
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => textareaRef.current?.focus(),
        setText: (value: string) => setInputText(value),
        clear: () => setInputText(''),
      }),
      [],
    );

    const trimmed = inputText.trim();
    const canSend = trimmed.length > 0 && !isThinking;

    function submit() {
      if (!canSend) return;
      const text = trimmed;
      setInputText('');
      onSend(text);
    }

    return (
      <div className={`w-full ${maxWidthClass} mx-auto`}>
        <div className="rounded-[24px] border border-white/[0.14] bg-[#050507] p-4 sm:p-5 transition-colors hover:border-white/[0.24] focus-within:border-white/40">
          {attachedFiles.length > 0 && (
            <div className="flex flex-wrap gap-2 px-1 pb-3">
              {attachedFiles.map((file) => (
                <div
                  key={file.id}
                  className="inline-flex items-center gap-2 rounded-xl border border-white/[0.16] bg-[#000000] px-3 py-1.5 text-[14px] text-white"
                >
                  <FileText className="h-3.5 w-3.5 shrink-0 text-zinc-300" aria-hidden="true" />
                  <span className="max-w-[220px] truncate font-semibold">{file.name}</span>
                  <span className="text-[12.5px] capitalize text-zinc-400">{file.kind}</span>
                  <button
                    type="button"
                    onClick={onRemoveAttachment}
                    aria-label="Remove attachment"
                    className={`ml-0.5 cursor-pointer rounded text-zinc-400 transition-colors hover:text-red-400 ${FOCUS_RING}`}
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            aria-label="Ask about your course"
            maxLength={1500}
            rows={inputText.length > 180 ? 4 : inputText.length > 90 ? 3 : 2}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={placeholderText}
            className="min-h-[60px] w-full resize-none bg-transparent px-1.5 py-1 text-[17px] leading-relaxed text-white placeholder:text-zinc-500 focus:outline-none caret-white"
          />

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2.5 border-t border-white/[0.08] pt-3">
            <button
              ref={attachButtonRef}
              type="button"
              onClick={onOpenAttach}
              className={`inline-flex h-10 shrink-0 items-center gap-2 rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[14.5px] font-semibold text-white whitespace-nowrap transition-colors hover:border-white/30 hover:bg-white/[0.06] cursor-pointer ${FOCUS_RING}`}
              title="Attach document"
              aria-label="Attach file"
            >
              <Paperclip className="h-4 w-4 shrink-0 text-zinc-300" aria-hidden="true" />
              <span>Attach</span>
              {attachedFiles.length > 0 && (
                <span className="font-space text-[13px] font-bold tabular-nums text-white">
                  ({attachedFiles.length})
                </span>
              )}
            </button>

            <div className="ml-auto flex items-center gap-2.5">
              <ObsidianSelect
                ariaLabel="Response style"
                value={skillOverride}
                options={SKILL_SELECT_OPTIONS}
                onChange={onSkillChange}
                placement="top"
                align="right"
                title="Optional style override for this turn"
                triggerClassName="h-10 rounded-xl px-4 text-[14px] font-semibold border-white/[0.16] bg-[#000000] hover:bg-white/[0.06] hover:border-white/30"
                menuClassName="min-w-[184px]"
              />
              {isThinking ? (
                <button
                  type="button"
                  onClick={onStop}
                  aria-label="Stop response"
                  className={`flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full bg-white text-black transition-colors hover:bg-zinc-200 ${FOCUS_RING}`}
                >
                  <Square className="h-4 w-4" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={submit}
                  disabled={!canSend}
                  className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-all ${FOCUS_RING} ${
                    canSend
                      ? 'cursor-pointer bg-white text-black hover:bg-zinc-200 active:scale-95'
                      : 'cursor-not-allowed border border-white/[0.14] bg-[#000000] text-zinc-500'
                  }`}
                  aria-label="Send message"
                  title="Send message"
                >
                  <ArrowUp className="h-[18px] w-[18px] stroke-[2.5]" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }),
);
