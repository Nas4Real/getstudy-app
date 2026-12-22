'use client';

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ShieldAlert, X } from 'lucide-react';

export interface StudioConfirmModalProps {
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly tone?: 'default' | 'danger' | 'emerald';
  readonly requireStepUp?: boolean;
  readonly reasonPlaceholder?: string;
  readonly busy?: boolean;
  readonly errorText?: string | null;
  readonly onClose: () => void;
  readonly onConfirm: (payload: { readonly reason: string; readonly stepUpConfirmed: boolean }) => void | Promise<void>;
}

/**
 * Reusable portaled Monolith Bento confirmation modal for any mutating AI Studio action.
 * Eliminates hidden off-screen reason inputs and keeps emergency disable free of MFA friction.
 */
export function AiStudioConfirmModal({
  open,
  title,
  description,
  confirmLabel,
  tone = 'default',
  requireStepUp = false,
  reasonPlaceholder = 'Short reason saved in the activity log',
  busy = false,
  errorText = null,
  onClose,
  onConfirm,
}: StudioConfirmModalProps) {
  const [reason, setReason] = useState('');
  const [stepUpConfirmed, setStepUpConfirmed] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const [prevOpen, setPrevOpen] = useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (open) {
      setReason('');
      setStepUpConfirmed(false);
      setLocalError(null);
    }
  }

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, busy, onClose]);

  if (!open || typeof document === 'undefined') return null;

  const displayedError = localError ?? errorText;

  const confirmBtnClass =
    tone === 'danger'
      ? 'h-11 rounded-xl border border-red-400/50 bg-red-500/20 hover:bg-red-500/30 px-5 text-[15.5px] font-extrabold text-red-100 transition-colors disabled:opacity-50 cursor-pointer'
      : tone === 'emerald'
        ? 'h-11 rounded-xl border border-emerald-400/50 bg-emerald-500/20 hover:bg-emerald-500/30 px-5 text-[15.5px] font-extrabold text-emerald-100 transition-colors disabled:opacity-50 cursor-pointer'
        : 'h-11 rounded-xl bg-white hover:bg-zinc-200 px-5 text-[15.5px] font-extrabold text-black transition-colors disabled:opacity-50 cursor-pointer';

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = reason.trim();
    if (!trimmed) {
      setLocalError('Enter a short reason before confirming.');
      return;
    }
    setLocalError(null);
    void onConfirm({ reason: trimmed, stepUpConfirmed: requireStepUp ? stepUpConfirmed : false });
  }

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-[110] flex items-center justify-center p-4 sm:p-6"
    >
      <div
        className="fixed inset-0 bg-black/80 backdrop-blur-sm"
        onClick={() => {
          if (!busy) onClose();
        }}
        aria-hidden="true"
      />
      <div className="font-jakarta relative z-10 w-full max-w-[540px] rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)] overflow-hidden">
        <div
          className={`px-7 py-5 border-b border-white/[0.09] flex items-start justify-between gap-4 bg-[#09090D] ${
            tone === 'danger'
              ? 'border-t-2 border-t-red-500/75'
              : tone === 'emerald'
                ? 'border-t-2 border-t-emerald-500/75'
                : ''
          }`}
        >
          <div className="space-y-1">
            <h3 className="text-[22px] font-extrabold tracking-[-0.02em] text-white leading-tight">
              {title}
            </h3>
            <p className="text-[15.5px] font-medium text-zinc-300 leading-snug">{description}</p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label="Close confirmation"
            className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white cursor-pointer shrink-0 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-7 space-y-5">
          {displayedError && (
            <div
              role="alert"
              className="rounded-xl border border-red-400/40 bg-red-500/15 px-4 py-3 text-[15px] font-bold text-red-100"
            >
              {displayedError}
            </div>
          )}

          <div>
            <label htmlFor="studio-confirm-reason" className="block text-[16px] font-extrabold text-white">
              Reason
            </label>
            <input
              id="studio-confirm-reason"
              type="text"
              maxLength={500}
              autoFocus
              value={reason}
              onChange={e => setReason(e.target.value)}
              placeholder={reasonPlaceholder}
              className="mt-2 w-full h-[52px] rounded-xl border border-white/[0.16] bg-[#000000] px-4 text-[16.5px] font-semibold text-white placeholder:text-zinc-400 focus:border-white/55 focus:outline-none transition-colors"
            />
          </div>

          {requireStepUp && (
            <label className="flex items-center gap-3.5 rounded-xl border border-white/[0.14] bg-[#040406] px-4 py-4 text-[15.5px] text-zinc-200 cursor-pointer hover:border-white/[0.25] transition-colors">
              <input
                type="checkbox"
                checked={stepUpConfirmed}
                onChange={e => setStepUpConfirmed(e.target.checked)}
                className="h-5 w-5 accent-white shrink-0"
              />
              <span className="font-bold text-white">Confirm owner security check (2FA)</span>
            </label>
          )}

          {tone === 'danger' && !requireStepUp && (
            <div className="flex items-center gap-2.5 text-[15px] font-semibold text-red-200">
              <ShieldAlert className="w-4 h-4 text-red-400 shrink-0" />
              <span>Applies immediately with no extra delay.</span>
            </div>
          )}

          <div className="flex items-center justify-between gap-3 pt-4 border-t border-white/[0.09]">
            <button
              type="button"
              disabled={busy}
              onClick={onClose}
              className="h-11 rounded-xl border border-white/[0.16] bg-[#000000] px-5 text-[15.5px] font-bold text-zinc-200 hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button type="submit" disabled={busy} className={confirmBtnClass}>
              {busy ? 'Applying...' : confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}
