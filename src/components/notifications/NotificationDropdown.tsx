'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, BellOff, CheckCheck, X } from 'lucide-react';
import type { NotificationItem } from '@/lib/workspace/notifications';
import { FOCUS_RING, NUMERAL_STYLE, SANS_STYLE } from '../common/uiTokens';
import type { NotificationFeed } from './useNotifications';

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'unread', label: 'Unread' },
  { id: 'announcement', label: 'Announcements' },
] as const;

const DESKTOP_WIDTH = 440;
const VIEWPORT_MARGIN = 16;

function getDotColor(type: NotificationItem['type']) {
  switch (type) {
    case 'exam':
      return 'bg-rose-400';
    case 'task':
      return 'bg-sky-400';
    case 'session':
      return 'bg-emerald-400';
    case 'announcement':
      return 'bg-amber-400';
    default:
      return 'bg-zinc-400';
  }
}

interface PopupCoords {
  top: number;
  left?: number;
  right?: number;
  width?: number;
  maxHeight: number;
}

function computePopupCoords(triggerEl: HTMLButtonElement | null): PopupCoords {
  if (typeof window === 'undefined') {
    return { top: 64, right: 16, width: DESKTOP_WIDTH, maxHeight: 560 };
  }
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const rect = triggerEl?.getBoundingClientRect();

  if (vw < 640) {
    const top = rect ? Math.max(60, Math.round(rect.bottom + 8)) : 64;
    return {
      top,
      left: 12,
      right: 12,
      maxHeight: Math.max(260, vh - top - 16),
    };
  }

  const width = Math.min(DESKTOP_WIDTH, vw - VIEWPORT_MARGIN * 2);
  const top = rect
    ? Math.min(Math.round(rect.bottom + 10), Math.max(64, vh - 280))
    : 64;
  const idealRight = rect ? Math.round(vw - rect.right) : VIEWPORT_MARGIN;
  const maxRight = Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN);
  const right = Math.min(Math.max(VIEWPORT_MARGIN, idealRight), maxRight);

  return {
    top,
    right,
    width,
    maxHeight: Math.max(280, vh - top - 20),
  };
}

export function NotificationDropdown({
  feed,
  onClose,
  onNavigateToNotifications,
  trigger,
}: {
  feed: NotificationFeed;
  onClose: () => void;
  onNavigateToNotifications: () => void;
  trigger: React.RefObject<HTMLButtonElement | null>;
}) {
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<PopupCoords>(() => computePopupCoords(trigger.current));
  const { items: filteredNotifications, filter, unreadCount } = feed;

  useLayoutEffect(() => {
    const updatePosition = () => {
      setCoords(computePopupCoords(trigger.current));
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [trigger]);

  useEffect(() => {
    function outside(event: MouseEvent) {
      if (!(event.target instanceof Node)) return;
      if (!dropdownRef.current?.contains(event.target) && !trigger.current?.contains(event.target)) {
        onClose();
      }
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        onClose();
        trigger.current?.focus();
      }
    }
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [onClose, trigger]);

  if (typeof document === 'undefined') return null;

  const emptyLabel =
    filter === 'unread'
      ? 'No unread notifications'
      : filter === 'announcement'
        ? 'No announcements'
        : 'No notifications';
  const emptySubtext =
    filter === 'unread'
      ? 'Everything has been reviewed.'
      : filter === 'announcement'
        ? 'Product updates and important notices will appear here.'
        : 'You are caught up with upcoming deadlines, classes, and updates.';

  return createPortal(
    <div
      ref={dropdownRef}
      role="dialog"
      aria-label="Notifications"
      style={{
        ...SANS_STYLE,
        top: coords.top,
        left: coords.left,
        right: coords.right,
        width: coords.width,
        maxHeight: coords.maxHeight,
      }}
      className="fixed z-[220] bg-[#050507] border border-white/[0.16] rounded-2xl shadow-[0_28px_72px_rgba(0,0,0,0.95)] flex flex-col overflow-hidden font-jakarta"
    >
      {/* Header */}
      <div className="px-5 py-4 border-b border-white/[0.1] bg-[#050507] flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <h3 className="text-[19px] font-extrabold text-white tracking-[-0.02em] leading-none">
            Notifications
          </h3>
          {!feed.error && !feed.loading && (
            <span
              style={NUMERAL_STYLE}
              className={`px-2.5 py-0.5 rounded-full text-[13px] font-bold tabular-nums border ${
                unreadCount > 0
                  ? 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                  : 'bg-white/[0.06] text-zinc-300 border-white/[0.12]'
              }`}
            >
              {unreadCount}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {unreadCount > 0 && (
            <button
              type="button"
              onClick={() => void feed.markAll()}
              disabled={feed.busy || feed.loading}
              className={`text-[13.5px] font-bold text-zinc-200 hover:text-white px-3 py-1.5 rounded-lg hover:bg-white/[0.08] transition-colors inline-flex items-center gap-1.5 cursor-pointer ${FOCUS_RING}`}
              title="Mark all as read"
            >
              <CheckCheck className="w-4 h-4 text-emerald-400" aria-hidden="true" />
              <span>Mark all read</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close notification panel"
            className={`w-8 h-8 rounded-lg text-zinc-300 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
            title="Close"
          >
            <X className="w-[18px] h-[18px]" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="px-5 py-3 border-b border-white/[0.09] bg-[#000000] flex items-center gap-2 shrink-0">
        {FILTERS.map((f) => {
          const isActive = filter === f.id;
          const tabCount = feed.counts[f.id];
          return (
            <button
              key={f.id}
              type="button"
              onClick={() => feed.changeFilter(f.id)}
              aria-pressed={isActive}
              className={`px-3.5 py-1.5 rounded-lg text-[13.5px] font-bold transition-colors cursor-pointer inline-flex items-center gap-1.5 ${FOCUS_RING} ${
                isActive
                  ? 'bg-white text-black'
                  : 'text-zinc-300 hover:text-white hover:bg-white/[0.08]'
              }`}
            >
              <span>{f.label}</span>
              {!feed.error && !feed.loading && (
                <span
                  style={NUMERAL_STYLE}
                  className={`text-[12.5px] tabular-nums ${
                    isActive ? 'text-black/70' : 'text-zinc-400'
                  }`}
                >
                  {tabCount}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Feed */}
      <div className="flex-1 min-h-0 max-h-[380px] overflow-y-auto scrollbar-hide divide-y divide-white/[0.07]">
        {feed.error && (
          <p role="alert" className="px-5 py-3.5 text-[14px] text-rose-300">
            {feed.error}{' '}
            <button type="button" className="underline font-bold" onClick={feed.retry}>
              Retry
            </button>
          </p>
        )}
        {feed.loading ? (
          <p role="status" className="px-5 py-7 text-[14.5px] text-zinc-300">
            Loading notifications…
          </p>
        ) : feed.error && filteredNotifications.length === 0 ? null : filteredNotifications.length === 0 ? (
          <div className="py-12 px-6 flex flex-col items-center text-center gap-2.5">
            <div className="w-11 h-11 rounded-xl bg-white/[0.04] border border-white/[0.1] flex items-center justify-center text-zinc-300">
              <BellOff className="w-5 h-5" aria-hidden="true" />
            </div>
            <p className="text-[16.5px] font-bold text-white tracking-tight">{emptyLabel}</p>
            <p className="text-[14px] font-medium text-zinc-300 max-w-[310px] leading-relaxed">
              {emptySubtext}
            </p>
          </div>
        ) : (
          filteredNotifications.map((n) => (
            <div
              key={n.id}
              onClick={() => {
                if (!n.read && !feed.busy && !feed.loading) void feed.toggle(n);
              }}
              className={`px-5 py-4 transition-colors cursor-pointer flex items-start gap-3.5 group ${
                !n.read
                  ? 'bg-white/[0.03] hover:bg-white/[0.06]'
                  : 'hover:bg-white/[0.03] opacity-75 hover:opacity-100'
              }`}
            >
              <span
                className={`w-2.5 h-2.5 rounded-full mt-2 shrink-0 ${
                  !n.read ? getDotColor(n.type) : 'bg-zinc-600'
                }`}
                aria-hidden="true"
              />

              <div className="flex-1 min-w-0">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-[15.5px] font-bold text-white truncate leading-snug">
                    {n.title}
                  </span>
                  <span
                    style={NUMERAL_STYLE}
                    className="text-[13px] font-semibold text-zinc-400 tabular-nums shrink-0"
                  >
                    {n.timestamp}
                  </span>
                </div>

                <p className="text-[14px] font-medium text-zinc-300 line-clamp-2 mt-1 leading-relaxed">
                  {n.message}
                </p>

                {(n.actionLabel || n.subject) && (
                  <div className="mt-2 flex items-center gap-2.5 flex-wrap">
                    {n.actionLabel && (
                      <button
                        type="button"
                        disabled={feed.busy || feed.loading}
                        onClick={(e) => {
                          e.stopPropagation();
                          void feed.open(n);
                        }}
                        className={`inline-flex items-center gap-1.5 text-[13.5px] font-bold text-sky-300 hover:text-white cursor-pointer ${FOCUS_RING}`}
                      >
                        <span>{n.actionLabel}</span>
                        <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    )}
                    {n.subject && (
                      <span className="text-[13px] font-semibold text-zinc-400">
                        · {n.subject}
                      </span>
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void feed.dismiss(n);
                }}
                disabled={feed.busy || feed.loading}
                aria-label="Dismiss notification"
                className={`opacity-75 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 w-8 h-8 rounded-lg text-zinc-400 hover:text-white hover:bg-white/[0.08] flex items-center justify-center transition-all cursor-pointer shrink-0 ${FOCUS_RING}`}
                title="Dismiss"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          ))
        )}
      </div>

      {/* Footer */}
      <div className="px-5 py-3.5 border-t border-white/[0.1] bg-[#000000] shrink-0">
        <button
          type="button"
          onClick={() => {
            onNavigateToNotifications();
            onClose();
          }}
          className={`w-full py-2 text-[14.5px] font-bold text-zinc-100 hover:text-white flex items-center justify-between cursor-pointer group ${FOCUS_RING}`}
        >
          <span>Open Full Notifications Screen</span>
          <ArrowRight
            className="w-4 h-4 text-zinc-300 group-hover:text-white group-hover:translate-x-0.5 transition-all"
            aria-hidden="true"
          />
        </button>
      </div>
    </div>,
    document.body,
  );
}
