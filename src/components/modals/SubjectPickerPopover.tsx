import React from 'react';
import { Check, ChevronDown, Tag } from 'lucide-react';
import { FOCUS_RING } from '../common/uiTokens';

export interface SubjectOption {
  id: string;
  name: string;
}

export interface SubjectPickerPopoverProps {
  subjects: SubjectOption[];
  selectedId: string;
  isOpen: boolean;
  containerRef: React.RefObject<HTMLDivElement | null>;
  allowNone?: boolean;
  noneLabel?: string;
  menuWidthClass?: string;
  onToggleOpen: () => void;
  onSelect: (subjectId: string) => void;
}

/**
 * Shared quiet monochrome subject picker popover used in modal footers
 * (NewTaskModal, NewSessionModal, NewChapterModal).
 */
export const SubjectPickerPopover: React.FC<SubjectPickerPopoverProps> = ({
  subjects,
  selectedId,
  isOpen,
  containerRef,
  allowNone = false,
  noneLabel = 'No subject',
  menuWidthClass = 'w-[192px]',
  onToggleOpen,
  onSelect,
}) => {
  const selectedSubject = subjects.find((s) => s.id === selectedId) ?? null;

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        aria-label={selectedSubject ? `Subject: ${selectedSubject.name}` : allowNone ? noneLabel : 'Select subject'}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        onClick={onToggleOpen}
        className={`inline-flex items-center gap-1.5 h-8 px-2 rounded-lg text-[13px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
          isOpen || selectedSubject
            ? 'bg-white/[0.08] text-white'
            : 'text-white/65 hover:text-white hover:bg-white/[0.08]'
        }`}
      >
        <Tag className="w-3.5 h-3.5 shrink-0 opacity-75" aria-hidden="true" />
        {selectedSubject ? (
          <span className="font-bold text-white truncate max-w-[130px]">{selectedSubject.name}</span>
        ) : (
          <span>Subject</span>
        )}
        <ChevronDown
          className={`w-3 h-3 text-white/50 transition-transform ${
            isOpen ? 'rotate-180 text-white' : ''
          }`}
          aria-hidden="true"
        />
      </button>

      {isOpen && (
        <div
          role={allowNone ? 'group' : 'listbox'}
          aria-label={allowNone ? 'Choose subject (optional)' : 'Choose subject'}
          className={`absolute left-0 bottom-full mb-2 z-50 max-h-56 overflow-y-auto overscroll-contain ${menuWidthClass} rounded-xl border border-white/[0.16] bg-[#000000] p-1.5`}
        >
          <div className="space-y-0.5">
            {allowNone && (
              <>
                <button
                  type="button"
                  aria-pressed={selectedId === ''}
                  onClick={() => onSelect('')}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-[13.5px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                    selectedId === ''
                      ? 'bg-white/[0.08] text-white'
                      : 'text-white/65 hover:text-white hover:bg-white/[0.06]'
                  }`}
                >
                  <span>{noneLabel}</span>
                  {selectedId === '' && <Check className="w-4 h-4 text-white shrink-0" aria-hidden="true" />}
                </button>
                <div className="h-px bg-white/[0.08] my-1" />
              </>
            )}

            {subjects.map((s) => {
              const isSelected = s.id === selectedId;
              return (
                <button
                  key={s.id}
                  type="button"
                  role={allowNone ? undefined : 'option'}
                  aria-selected={allowNone ? undefined : isSelected}
                  aria-pressed={allowNone ? isSelected : undefined}
                  onClick={() => onSelect(s.id)}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-[13.5px] font-semibold transition-colors cursor-pointer ${FOCUS_RING} ${
                    isSelected
                      ? 'bg-white/[0.08] text-white'
                      : 'text-white/85 hover:text-white hover:bg-white/[0.06]'
                  }`}
                >
                  <span className="truncate">{s.name}</span>
                  {isSelected && <Check className="w-4 h-4 text-white shrink-0" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
