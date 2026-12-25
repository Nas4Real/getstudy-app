'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { FOCUS_RING } from './uiTokens';

export interface ObsidianSelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly triggerLabel?: string;
}

export interface ObsidianSelectProps<T extends string = string> {
  readonly id?: string;
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly value: T;
  readonly options: readonly ObsidianSelectOption<T>[];
  readonly onChange: (value: T) => void;
  readonly disabled?: boolean;
  readonly placement?: 'top' | 'bottom';
  readonly align?: 'left' | 'right';
  readonly title?: string;
  readonly className?: string;
  readonly triggerClassName?: string;
  readonly menuClassName?: string;
}

/**
 * Reusable accessible obsidian listbox dropdown.
 * Replaces native <select> elements to ensure consistent vertical centering,
 * custom obsidian surfaces across OSes, and full WCAG 2.1 AA keyboard navigation.
 */
export function ObsidianSelect<T extends string = string>({
  id,
  ariaLabel,
  ariaLabelledBy,
  value,
  options,
  onChange,
  disabled = false,
  placement = 'bottom',
  align = 'left',
  title,
  className = '',
  triggerClassName = '',
  menuClassName = '',
}: ObsidianSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(() =>
    Math.max(0, options.findIndex((opt) => opt.value === value)),
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();
  const valueId = useId();

  const isOpen = open && !disabled && options.length > 0;
  const selectedIndex = Math.max(0, options.findIndex((opt) => opt.value === value));
  const selectedOption = options[selectedIndex] ?? options[0];
  const selectedText = selectedOption ? (selectedOption.triggerLabel ?? selectedOption.label) : '';
  const clampedActiveIndex =
    options.length > 0 ? Math.max(0, Math.min(options.length - 1, activeIndex)) : 0;

  useEffect(() => {
    optionRefs.current.length = options.length;
  }, [options.length]);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const btn = optionRefs.current[clampedActiveIndex];
    btn?.focus();
  }, [isOpen, clampedActiveIndex]);

  function openMenu(initialIdx: number) {
    if (disabled || options.length === 0) return;
    const clamped = Math.max(0, Math.min(options.length - 1, initialIdx));
    setActiveIndex(clamped);
    setOpen(true);
  }

  function selectValue(nextValue: T) {
    setOpen(false);
    if (nextValue !== value) onChange(nextValue);
    triggerRef.current?.focus();
  }

  function handleTriggerKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (disabled || options.length === 0) return;
    if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      openMenu(selectedIndex);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      openMenu(selectedIndex > 0 ? selectedIndex - 1 : options.length - 1);
    }
  }

  function handleOptionKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, idx: number) {
    if (options.length === 0) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((idx + 1) % options.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((idx - 1 + options.length) % options.length);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setActiveIndex(options.length - 1);
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  }

  const menuPositionClass =
    placement === 'top' ? 'bottom-full mb-2' : 'top-full mt-2';
  const menuAlignClass =
    align === 'right' ? 'right-0' : 'left-0';

  const triggerAriaLabelledBy = ariaLabelledBy ? `${ariaLabelledBy} ${valueId}` : undefined;
  const triggerAriaLabel = ariaLabelledBy
    ? undefined
    : ariaLabel
      ? selectedText
        ? `${ariaLabel}: ${selectedText}`
        : ariaLabel
      : undefined;

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-label={triggerAriaLabel}
        aria-labelledby={triggerAriaLabelledBy}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        title={title}
        onClick={() => (isOpen ? setOpen(false) : openMenu(selectedIndex))}
        onKeyDown={handleTriggerKeyDown}
        className={`inline-flex items-center justify-between gap-2 whitespace-nowrap bg-black hover:bg-white/[0.06] border border-white/[0.14] hover:border-white/25 text-zinc-200 hover:text-white transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${FOCUS_RING} ${triggerClassName}`}
      >
        <span id={valueId} className="truncate whitespace-nowrap">
          {selectedText}
        </span>
        <ChevronDown
          className={`w-4 h-4 text-zinc-400 shrink-0 transition-transform ${isOpen ? 'rotate-180 text-white' : ''}`}
          aria-hidden="true"
        />
      </button>

      {isOpen && (
        <div
          id={listboxId}
          role="listbox"
          aria-labelledby={ariaLabelledBy}
          aria-label={ariaLabelledBy ? undefined : (ariaLabel ?? 'Options')}
          className={`absolute ${menuPositionClass} ${menuAlignClass} z-50 max-h-60 overflow-y-auto overscroll-contain rounded-xl border border-white/[0.14] bg-[#060609] p-1 shadow-[0_14px_36px_rgba(0,0,0,0.85)] ${menuClassName}`}
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === value;
            return (
              <button
                key={opt.value}
                ref={(el) => {
                  optionRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                tabIndex={idx === clampedActiveIndex ? 0 : -1}
                aria-selected={isSelected}
                onClick={() => selectValue(opt.value)}
                onKeyDown={(e) => handleOptionKeyDown(e, idx)}
                className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg text-[13.5px] font-semibold text-left transition-colors cursor-pointer ${FOCUS_RING} ${
                  isSelected
                    ? 'bg-white/[0.10] text-white'
                    : 'text-zinc-300 hover:text-white hover:bg-white/[0.05]'
                }`}
              >
                <span className="truncate">{opt.label}</span>
                {isSelected && <Check className="w-3.5 h-3.5 text-white shrink-0" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
