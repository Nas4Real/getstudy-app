'use client';

import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronUp, X } from 'lucide-react';

interface AdminSlideDrawerProps {
  readonly open: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly badge?: ReactNode;
  readonly onClose: () => void;
  readonly onPrev?: () => void;
  readonly onNext?: () => void;
  readonly canPrev?: boolean;
  readonly canNext?: boolean;
  readonly dirty?: boolean;
  readonly onDiscard?: () => void;
  readonly onSave?: () => void;
  readonly saveLabel?: string;
  readonly saving?: boolean;
  readonly footer?: ReactNode;
  readonly children: ReactNode;
}

export function AdminSlideDrawer({
  open,
  title,
  subtitle,
  badge,
  onClose,
  onPrev,
  onNext,
  canPrev = false,
  canNext = false,
  dirty = false,
  onDiscard,
  onSave,
  saveLabel = 'Save Changes',
  saving = false,
  footer,
  children,
}: AdminSlideDrawerProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (e.key === 'Escape' && !saving) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      } else if (!inEditable && e.key === 'ArrowUp' && onPrev && canPrev) {
        e.preventDefault();
        onPrev();
      } else if (!inEditable && e.key === 'ArrowDown' && onNext && canNext) {
        e.preventDefault();
        onNext();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, saving, onClose, onPrev, onNext, canPrev, canNext]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-[100] flex justify-end"
    >
      <div
        className="fixed inset-0 bg-black/80 backdrop-blur-[2px]"
        onClick={() => {
          if (!saving) onClose();
        }}
        aria-hidden="true"
      />
      <aside className="font-jakarta relative z-10 w-full max-w-[620px] h-full bg-[#07070A] border-l border-white/[0.15] shadow-[-24px_0_70px_rgba(0,0,0,0.95)] flex flex-col">
        <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex items-start justify-between gap-4 shrink-0">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-3 flex-wrap">
              <h2 className="text-[22px] font-extrabold tracking-[-0.02em] text-white leading-tight">
                {title}
              </h2>
              {badge}
            </div>
            {subtitle && (
              <p className="text-[15.5px] font-semibold text-zinc-300 leading-snug">
                {subtitle}
              </p>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {(onPrev || onNext) && (
              <div className="inline-flex items-center rounded-xl border border-white/[0.15] bg-[#000000] p-1">
                <button
                  type="button"
                  onClick={onPrev}
                  disabled={!canPrev}
                  aria-label="Previous item (Arrow Up)"
                  title="Previous (↑)"
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-white hover:bg-white/[0.10] disabled:opacity-30 cursor-pointer"
                >
                  <ChevronUp className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={onNext}
                  disabled={!canNext}
                  aria-label="Next item (Arrow Down)"
                  title="Next (↓)"
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-white hover:bg-white/[0.10] disabled:opacity-30 cursor-pointer"
                >
                  <ChevronDown className="w-4 h-4" />
                </button>
              </div>
            )}
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              aria-label="Close panel"
              className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-7 py-6 space-y-6">{children}</div>

        {dirty && onSave ? (
          <div className="px-7 py-4 bg-[#09090D] border-t border-white/[0.09] flex items-center justify-between gap-4 shrink-0">
            <span className="text-[16px] font-extrabold text-amber-300">Unsaved changes</span>
            <div className="flex items-center gap-3">
              {onDiscard && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={onDiscard}
                  className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] px-5 text-[15.5px] font-bold text-white hover:bg-white/[0.08] cursor-pointer"
                >
                  Discard
                </button>
              )}
              <button
                type="button"
                disabled={saving}
                onClick={onSave}
                className="h-11 rounded-xl bg-white hover:bg-zinc-200 px-6 text-[15.5px] font-extrabold text-black cursor-pointer disabled:opacity-50"
              >
                {saving ? 'Saving...' : saveLabel}
              </button>
            </div>
          </div>
        ) : footer ? (
          <div className="px-7 py-4 bg-[#09090D] border-t border-white/[0.09] shrink-0">{footer}</div>
        ) : null}
      </aside>
    </div>,
    document.body,
  );
}
