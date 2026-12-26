'use client';

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import {
  computeFloatingMenuGeometry,
  normalizePortaledMenuClassName,
  type FloatingMenuStyle,
} from './obsidianSelectGeometry';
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
  readonly matchTriggerWidth?: boolean;
  readonly className?: string;
  readonly triggerClassName?: string;
  readonly menuClassName?: string;
}

/**
 * Reusable accessible obsidian listbox dropdown.
 * Portals to `closest('dialog') ?? document.body` with fixed positioning so it is never
 * clipped inside scrollable drawers or modals while staying in native <dialog> top-layer.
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
  matchTriggerWidth = false,
  className = '',
  triggerClassName = '',
  menuClassName = '',
}: ObsidianSelectProps<T>) {
  const { className: safeMenuClassName, wantsTriggerWidth } =
    normalizePortaledMenuClassName(menuClassName);
  const shouldMatchTriggerWidth = matchTriggerWidth || wantsTriggerWidth;
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(() =>
    Math.max(0, options.findIndex((opt) => opt.value === value)),
  );
  const [menuStyle, setMenuStyle] = useState<FloatingMenuStyle | null>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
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

  const updateMenuPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === 'undefined') return;
    const rect = trigger.getBoundingClientRect();
    setMenuStyle(
      computeFloatingMenuGeometry({
        rect,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        placement,
        align,
        matchTriggerWidth: shouldMatchTriggerWidth,
      }),
    );
  }, [placement, align, shouldMatchTriggerWidth]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    const trigger = triggerRef.current;
    const host = trigger?.closest('dialog') ?? document.body;
    setPortalTarget(host instanceof HTMLElement ? host : document.body);
    updateMenuPosition();

    let rafId: number | null = null;
    const scheduleReposition = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updateMenuPosition();
      });
    };

    window.addEventListener('resize', scheduleReposition, { passive: true });
    window.addEventListener('scroll', scheduleReposition, { passive: true, capture: true });
    return () => {
      window.removeEventListener('resize', scheduleReposition);
      window.removeEventListener('scroll', scheduleReposition, { capture: true });
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [isOpen, updateMenuPosition]);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (containerRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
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
    if (!isOpen || !portalTarget) return;
    const btn = optionRefs.current[clampedActiveIndex];
    btn?.focus();
  }, [isOpen, portalTarget, clampedActiveIndex]);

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

  const triggerAriaLabelledBy = ariaLabelledBy ? `${ariaLabelledBy} ${valueId}` : undefined;
  const triggerAriaLabel = ariaLabelledBy
    ? undefined
    : ariaLabel
      ? selectedText
        ? `${ariaLabel}: ${selectedText}`
        : ariaLabel
      : undefined;

  const menuElement = isOpen && portalTarget && menuStyle ? (
    <div
      ref={menuRef}
      id={listboxId}
      role="listbox"
      aria-labelledby={ariaLabelledBy}
      aria-label={ariaLabelledBy ? undefined : (ariaLabel ?? 'Options')}
      style={{
        position: 'fixed',
        top: menuStyle.top,
        bottom: menuStyle.bottom,
        left: menuStyle.left,
        right: menuStyle.right,
        width: menuStyle.width,
        minWidth: menuStyle.minWidth,
        maxWidth: menuStyle.maxWidth,
      }}
      className={`z-[140] max-h-60 overflow-y-auto overscroll-contain rounded-xl border border-white/[0.14] bg-[#060609] p-1 shadow-[0_14px_36px_rgba(0,0,0,0.85)] ${safeMenuClassName}`}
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
  ) : null;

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

      {menuElement && portalTarget ? createPortal(menuElement, portalTarget) : null}
    </div>
  );
}
