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
        <div className="bg-[#08080B] border border-white/[0.13] hover:border-white/[0.20] focus-within:border-white/[0.32] focus-within:bg-[#0A0A0E] rounded-[24px] p-4 sm:p-5 transition-colors shadow-[0_24px_70px_-28px_rgba(0,0,0,0.95),inset_0_1px_0_0_rgba(255,255,255,0.08)]">
          {attachedFiles.length > 0 && (
            <div className="flex flex-wrap gap-2 px-1 pb-3">
              {attachedFiles.map((file) => (
                <div
                  key={file.id}
                  className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-black border border-white/[0.12] text-[13.5px] text-zinc-100"
                >
                  <FileText className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
                  <span className="font-semibold max-w-[220px] truncate">{file.name}</span>
                  <span className="text-zinc-500 text-[12.5px] capitalize">{file.kind}</span>
                  <button
                    type="button"
                    onClick={onRemoveAttachment}
                    aria-label="Remove attachment"
                    className={`text-zinc-400 hover:text-red-400 transition-colors ml-0.5 cursor-pointer rounded ${FOCUS_RING}`}
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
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
            className="w-full min-h-[60px] bg-transparent text-white text-[16.5px] sm:text-[17px] placeholder:text-zinc-500 focus:outline-none resize-none px-1.5 py-1 leading-relaxed caret-white"
          />

          <div className="flex flex-wrap items-center justify-between pt-3 mt-2 border-t border-white/[0.07] gap-2.5">
            <button
              type="button"
              onClick={onOpenAttach}
              className={`h-10 shrink-0 inline-flex items-center gap-2 px-3.5 rounded-xl bg-white/[0.03] hover:bg-white/[0.08] border border-white/[0.10] hover:border-white/[0.22] text-zinc-200 hover:text-white text-[14px] font-semibold whitespace-nowrap transition-colors cursor-pointer ${FOCUS_RING}`}
              title="Attach document or chapter"
              aria-label="Attach file"
            >
              <Paperclip className="w-4 h-4 text-zinc-400 shrink-0" aria-hidden="true" />
              <span>Attach</span>
              {attachedFiles.length > 0 && (
                <span className="text-[12.5px] font-space font-bold text-white tabular-nums">({attachedFiles.length})</span>
              )}
            </button>

            <div className="flex items-center gap-2.5 ml-auto">
              <ObsidianSelect
                ariaLabel="Response style"
                value={skillOverride}
                options={SKILL_SELECT_OPTIONS}
                onChange={onSkillChange}
                placement="top"
                align="right"
                title="Optional style override for this turn"
                triggerClassName="h-10 rounded-xl px-3.5 text-[13.5px] font-semibold border-white/[0.10] bg-white/[0.03] hover:bg-white/[0.08]"
                menuClassName="min-w-[184px]"
              />
              {isThinking ? (
                <button
                  type="button"
                  onClick={onStop}
                  aria-label="Stop response"
                  className={`w-10 h-10 shrink-0 rounded-full bg-white hover:bg-zinc-200 text-black flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
                >
                  <Square className="w-4 h-4" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={submit}
                  disabled={!canSend}
                  className={`w-10 h-10 shrink-0 rounded-full flex items-center justify-center transition-all ${FOCUS_RING} ${
                    canSend
                      ? 'bg-white hover:bg-zinc-200 text-black active:scale-95 shadow-[0_0_20px_rgba(255,255,255,0.16)] cursor-pointer'
                      : 'bg-white/[0.05] border border-white/[0.10] text-zinc-500 cursor-not-allowed'
                  }`}
                  aria-label="Send message"
                  title="Send message"
                >
                  <ArrowUp className="w-[18px] h-[18px] stroke-[2.25]" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }),
);
