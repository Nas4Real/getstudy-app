'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface AdminDropdownOption {
  readonly value: string;
  readonly label: string;
  readonly meta?: string;
}

interface AdminDropdownProps {
  readonly id?: string;
  readonly ariaLabel: string;
  readonly value: string;
  readonly options: readonly AdminDropdownOption[];
  readonly onChange: (value: string) => void;
  readonly menuMinWidthClass?: string;
  readonly fullWidth?: boolean;
  readonly roundedClass?: string;
  readonly hideTriggerMeta?: boolean;
}

interface MenuCoords {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly openUp: boolean;
}

export function AdminDropdown({
  id,
  ariaLabel,
  value,
  options,
  onChange,
  menuMinWidthClass = 'min-w-[280px]',
  fullWidth = false,
  roundedClass = 'rounded-full',
  hideTriggerMeta = false,
}: AdminDropdownProps) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const selected = options.find(o => o.value === value) ?? options[0];

  const updatePosition = () => {
    if (!buttonRef.current) return;
    const rect = buttonRef.current.getBoundingClientRect();
    const estimatedHeight = Math.min(340, options.length * 48 + 16);
    const spaceBelow = window.innerHeight - rect.bottom - 16;
    const spaceAbove = rect.top - 16;
    const openUp = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
    const minW = fullWidth ? rect.width : Math.max(rect.width, 220);
    const maxLeft = Math.max(12, window.innerWidth - minW - 12);
    const left = Math.min(Math.max(12, rect.left), maxLeft);
    const top = openUp ? Math.max(12, rect.top - 8) : rect.bottom + 8;
    setCoords({ top, left, width: rect.width, openUp });
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, options.length, fullWidth]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        rootRef.current &&
        !rootRef.current.contains(target) &&
        (!menuRef.current || !menuRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    const onScrollOrResize = () => updatePosition();
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open]);

  return (
    <div ref={rootRef} className={`relative ${fullWidth ? 'block w-full' : 'inline-block'}`}>
      <button
        ref={buttonRef}
        id={id}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen(prev => !prev)}
        className={`inline-flex items-center justify-between gap-3 min-h-[46px] ${roundedClass} border border-white/[0.18] bg-[#050507] hover:border-white/45 px-4 py-2 text-[16px] font-bold text-white transition-colors focus:outline-none cursor-pointer whitespace-nowrap ${
          fullWidth ? 'w-full' : ''
        }`}
      >
        <span className="inline-flex items-center gap-2.5 min-w-0 truncate">
          <span className="truncate">{selected?.label ?? ''}</span>
          {selected?.meta && !hideTriggerMeta && (
            <span className="text-[15px] font-semibold text-zinc-200 tabular-nums shrink-0">
              {selected.meta}
            </span>
          )}
        </span>
        <ChevronDown
          className={`w-4 h-4 text-zinc-200 shrink-0 transition-transform duration-200 ease-out ${
            open ? 'rotate-180 text-white' : ''
          }`}
        />
      </button>

      {open &&
        coords &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            role="listbox"
            aria-label={ariaLabel}
            style={{
              position: 'fixed',
              top: coords.top,
              left: coords.left,
              minWidth: Math.max(coords.width, 230),
              transform: coords.openUp ? 'translateY(-100%)' : undefined,
            }}
            className={`${fullWidth ? '' : menuMinWidthClass} max-w-[92vw] max-h-[320px] overflow-y-auto rounded-2xl border border-white/[0.22] bg-[#050507] py-1.5 z-[160] shadow-[0_24px_60px_rgba(0,0,0,0.92)] font-jakarta`}
          >
            {options.map(opt => {
              const active = opt.value === value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                  }}
                  className={`w-full px-4 py-3 flex items-center justify-between gap-4 text-left transition-colors duration-150 cursor-pointer ${
                    active
                      ? 'bg-white/[0.12] text-white'
                      : 'text-zinc-100 hover:bg-white/[0.07] hover:text-white'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="w-4 h-4 flex items-center justify-center shrink-0">
                      {active && <Check className="w-4 h-4 text-emerald-400" />}
                    </span>
                    <span className="text-[16px] font-bold whitespace-nowrap">{opt.label}</span>
                  </div>
                  {opt.meta && (
                    <span className="text-[15px] font-semibold text-zinc-200 tabular-nums shrink-0">
                      {opt.meta}
                    </span>
                  )}
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}
