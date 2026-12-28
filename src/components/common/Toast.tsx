'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Loader2,
  PencilLine,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import {
  dismissToast,
  pauseToast,
  resumeToast,
  triggerToastUndo,
  type ToastKind,
  type ToastPayload,
} from './toastStore';
import { CLOSE_ICON_BUTTON, PRIMARY_PILL, SANS_STYLE } from './uiTokens';

interface ToastProps {
  toast: ToastPayload | null;
}

function resolveVisualMeta(kind: ToastKind, restored: boolean): {
  stroke: string;
  iconColor: string;
} {
  if (restored) {
    return { stroke: '#34d399', iconColor: 'text-emerald-400' };
  }
  switch (kind) {
    case 'delete':
    case 'error':
      return { stroke: '#f87171', iconColor: 'text-red-400' };
    case 'create':
    case 'complete':
    case 'success':
      return { stroke: '#34d399', iconColor: 'text-emerald-400' };
    case 'modify':
      return { stroke: '#ffffff', iconColor: 'text-white' };
  }
}

function ToastActionIcon({
  kind,
  restored,
}: {
  kind: ToastKind;
  restored: boolean;
}) {
  if (restored) {
    return <Check className="h-[18px] w-[18px]" aria-hidden="true" />;
  }
  switch (kind) {
    case 'delete':
      return <Trash2 className="h-[18px] w-[18px]" aria-hidden="true" />;
    case 'error':
      return <AlertCircle className="h-[18px] w-[18px]" aria-hidden="true" />;
    case 'create':
      return <Plus className="h-[18px] w-[18px]" aria-hidden="true" />;
    case 'modify':
      return <PencilLine className="h-[18px] w-[18px]" aria-hidden="true" />;
    case 'complete':
    case 'success':
      return <CheckCircle2 className="h-[18px] w-[18px]" aria-hidden="true" />;
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export const Toast: React.FC<ToastProps> = ({ toast }) => {
  // Preserve last displayed payload while fading out so tone/copy never flash on dismiss.
  const [rendered, setRendered] = useState<ToastPayload | null>(toast);
  if (toast && toast !== rendered) {
    setRendered(toast);
  }

  const containerRef = useRef<HTMLDivElement>(null);
  const [tickNow, setTickNow] = useState<number>(() => Date.now());

  const activeId = toast?.id ?? null;
  const activePhase = toast?.phase ?? null;
  const activePaused = toast?.paused ?? false;
  const activeHasUndo = Boolean(toast?.undo);

  // Smooth perimeter countdown ticker only while visible, active, and running.
  useEffect(() => {
    if (activeId === null || activePhase !== 'active' || activePaused) return;
    const syncFrame = window.requestAnimationFrame(() => setTickNow(Date.now()));
    const interval = window.setInterval(() => {
      setTickNow(Date.now());
    }, 50);
    return () => {
      window.cancelAnimationFrame(syncFrame);
      window.clearInterval(interval);
    };
  }, [activeId, activePhase, activePaused]);

  // Global Ctrl+Z / Cmd+Z shortcut (guarded against text fields) + Escape dismiss.
  useEffect(() => {
    if (activeId === null || activePhase !== 'active') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        activeHasUndo &&
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === 'z'
      ) {
        if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) {
          return;
        }
        event.preventDefault();
        void triggerToastUndo(activeId);
        return;
      }

      if (event.key === 'Escape') {
        const focusInToast = Boolean(
          containerRef.current &&
            document.activeElement &&
            containerRef.current.contains(document.activeElement),
        );
        const hasOpenDialog = Boolean(document.querySelector('dialog[open]'));
        if (focusInToast || !hasOpenDialog) {
          dismissToast(activeId);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeId, activePhase, activeHasUndo]);

  const display = toast ?? rendered;
  const visible = Boolean(toast);
  const restored = display?.phase === 'restored';
  const undoing = display?.phase === 'undoing';
  const isError = display?.tone === 'error';
  const visual = resolveVisualMeta(display?.kind ?? 'success', restored);

  let progress = 0;
  if (display) {
    if (restored) {
      progress = 1;
    } else if (!visible) {
      progress = 0;
    } else if (display.paused || undoing) {
      progress = Math.max(0, Math.min(1, display.remainingMs / Math.max(1, display.durationMs)));
    } else {
      const elapsed = Math.max(0, tickNow - display.startedAt);
      const left = Math.max(0, display.remainingMs - elapsed);
      progress = Math.max(0, Math.min(1, left / Math.max(1, display.durationMs)));
    }
  }

  return (
    <div
      ref={containerRef}
      style={SANS_STYLE}
      role={visible ? (isError ? 'alert' : 'status') : undefined}
      aria-live={isError ? 'assertive' : 'polite'}
      aria-atomic="true"
      aria-hidden={visible ? undefined : true}
      onMouseEnter={() => {
        if (toast) pauseToast(toast.id);
      }}
      onMouseLeave={() => {
        if (toast) resumeToast(toast.id);
      }}
      onFocusCapture={() => {
        if (toast) pauseToast(toast.id);
      }}
      onBlurCapture={(event) => {
        if (toast && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
          resumeToast(toast.id);
        }
      }}
      className={`session-toast fixed bottom-6 sm:bottom-8 left-1/2 z-[150] w-[min(520px,calc(100vw-2rem))] rounded-2xl bg-[#050507] shadow-[0_24px_60px_-12px_rgba(0,0,0,0.92)] ${
        visible ? 'is-visible' : ''
      }`}
    >
      {/* Full-perimeter SVG border countdown (Variant 06 — Perimeter Trace) */}
      <svg
        className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
        aria-hidden="true"
      >
        <rect
          x="1"
          y="1"
          width="calc(100% - 2px)"
          height="calc(100% - 2px)"
          rx="15"
          ry="15"
          fill="none"
          stroke="rgba(255,255,255,0.10)"
          strokeWidth="1.5"
        />
        <rect
          x="1"
          y="1"
          width="calc(100% - 2px)"
          height="calc(100% - 2px)"
          rx="15"
          ry="15"
          fill="none"
          stroke={visual.stroke}
          strokeWidth="2"
          strokeLinecap="round"
          pathLength={100}
          strokeDasharray="100"
          strokeDashoffset={100 * (1 - progress)}
          style={{ transition: 'stroke-dashoffset 80ms linear, stroke 200ms ease' }}
        />
      </svg>

      <div className="relative z-10 flex items-center gap-3.5 sm:gap-4 px-4 sm:px-5 py-3.5 sm:py-4">
        <div
          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#000000] border border-white/[0.08] ${visual.iconColor} ${
            restored ? 'undo-restored-pop' : ''
          }`}
        >
          <ToastActionIcon kind={display?.kind ?? 'success'} restored={restored} />
        </div>

        <div className="min-w-0 flex-1 text-left">
          <p className="truncate text-[15px] sm:text-[15.5px] font-extrabold tracking-[-0.02em] text-white leading-snug">
            {display?.message ?? ''}
          </p>
          {display?.subtitle && (
            <p className="mt-0.5 truncate text-[13.5px] sm:text-[14px] font-medium text-white/65 leading-snug">
              {display.subtitle}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {display?.undo && !restored && (
            <button
              type="button"
              tabIndex={visible ? 0 : -1}
              disabled={!visible || undoing}
              onClick={() => {
                if (toast) void triggerToastUndo(toast.id);
              }}
              className={`${PRIMARY_PILL} group px-4 sm:px-5 py-2 sm:py-2.5 text-[13.5px] sm:text-[14px] active:scale-95`}
            >
              {undoing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RotateCcw
                  className="h-3.5 w-3.5 transition-transform duration-200 group-hover:-rotate-45"
                  aria-hidden="true"
                />
              )}
              <span>{undoing ? 'Undoing…' : (display.undo.label ?? 'Undo')}</span>
            </button>
          )}
          <button
            type="button"
            tabIndex={visible ? 0 : -1}
            disabled={!visible || undoing}
            onClick={() => {
              if (toast) dismissToast(toast.id);
            }}
            aria-label="Dismiss notification"
            className={CLOSE_ICON_BUTTON}
          >
            <X className="h-[18px] w-[18px]" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
};
