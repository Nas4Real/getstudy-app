import { useEffect, useRef } from 'react';
import { AlertCircle, ArrowRight, Bell, BellOff, CheckCheck, ClipboardCheck, Clock, X } from 'lucide-react';
import type { NotificationItem } from '@/lib/workspace/notifications';
import type { NotificationFeed } from './useNotifications';

const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'unread', label: 'Unread' },
  { id: 'exam', label: 'Exams' },
  { id: 'task', label: 'Tasks' },
] as const;

export function NotificationDropdown({ feed, onClose, onNavigateToNotifications, trigger }: {
  feed: NotificationFeed;
  onClose: () => void;
  onNavigateToNotifications: () => void;
  trigger: React.RefObject<HTMLButtonElement | null>;
}) {
  const dropdownRef = useRef<HTMLDivElement>(null);
  const { items: filteredNotifications, filter, unreadCount } = feed;

  useEffect(() => {
    function outside(event: MouseEvent) {
      if (!(event.target instanceof Node)) return;
      if (!dropdownRef.current?.contains(event.target) && !trigger.current?.contains(event.target)) onClose();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') { onClose(); trigger.current?.focus(); }
    }
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [onClose, trigger]);

  const getTypeMeta = (type: NotificationItem['type']) => {
    switch (type) {
      case 'exam':
        return {
          Icon: AlertCircle,
          badge: 'bg-rose-500/10 text-rose-400 border-rose-500/20',
        };
      case 'task':
        return {
          Icon: ClipboardCheck,
          badge: 'bg-sky-500/10 text-sky-400 border-sky-500/20',
        };
      case 'session':
        return {
          Icon: Clock,
          badge: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20',
        };
      default:
        return { Icon: Bell, badge: 'text-zinc-300 border-borderPanel' };
    }
  };

  return (
    <div
      ref={dropdownRef}
      className={`fixed inset-x-3 top-16 sm:top-12 max-w-[420px] mx-auto sm:mx-0 sm:absolute sm:inset-auto sm:right-0 sm:w-[420px] bg-panel border border-[#1f1f23] rounded-[22px] shadow-[0_25px_70px_rgba(0,0,0,0.98)] z-50 flex flex-col overflow-hidden max-h-[calc(100vh-5rem)] animate-in fade-in zoom-in-95 duration-150`}
    >
      {/* Subtle top ambient indicator */}
      <div className="h-[1px] w-full bg-gradient-to-r from-transparent via-[#27272a] to-transparent" />

      {/* Header Variant */}
      <div className="p-4 px-5 border-b border-[#18181b] bg-panel flex flex-col gap-3">
        {/* Top Header Row */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-cardBg border border-[#202024] text-zinc-200 flex items-center justify-center shrink-0">
              <Bell className="w-4 h-4" aria-hidden="true" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base font-bold text-white tracking-tight leading-none">Notifications</h3>
                {unreadCount > 0 && (
                  <span className="w-2 h-2 rounded-full bg-[#38bdf8]" />
                )}
              </div>
              {!feed.error && !feed.loading && <p className="text-[11.5px] font-medium text-zinc-400 mt-0.5">
                {unreadCount > 0 ? `${unreadCount} unread update${unreadCount > 1 ? 's' : ''}` : 'All caught up'}
              </p>}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={() => void feed.markAll()}
                disabled={feed.busy || feed.loading}
                className="text-[12px] font-semibold text-zinc-300 hover:text-white px-2.5 py-1 rounded-lg bg-cardBg hover:bg-cardHover border border-[#202024] transition-all flex items-center gap-1.5 cursor-pointer shadow-sm active:scale-95"
                title="Mark all as read"
              >
                <CheckCheck className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                <span>Mark read</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close notification panel"
              className="w-7 h-7 rounded-lg text-zinc-400 hover:text-white hover:bg-[#141417] flex items-center justify-center transition-colors cursor-pointer"
              title="Close"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Integrated Filter Pills Bar (No Clear All button) */}
        <div className="flex items-center gap-1 bg-[#000000] p-1 rounded-xl border border-[#18181b]">
          {FILTERS.map((f) => {
            const isActive = filter === f.id;
            const tabCount = feed.counts[f.id];
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => feed.changeFilter(f.id)}
                aria-pressed={filter === f.id}
                className={`flex-1 py-1.5 px-2 rounded-lg text-[12px] font-semibold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                  isActive
                    ? 'bg-cardHover text-white shadow-sm border border-borderPanel font-bold'
                    : 'text-textSubtle hover:text-zinc-300 hover:bg-panel'
                }`}
              >
                <span>{f.label}</span>
                {!feed.error && !feed.loading && (
                  <span
                    className={`text-[11px] px-1.5 py-0.2 rounded-full font-bold tabular-nums ${
                      isActive ? 'bg-[#38bdf8]/15 text-[#38bdf8]' : 'bg-white/[0.04] text-textSubtle'
                    }`}
                  >
                    {tabCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Notifications List (Seamless unified rows with deep dark / black tones) */}
      <div className="max-h-[350px] overflow-y-auto p-2 space-y-1 scrollbar-hide bg-panel">
        {feed.error && <p role="alert" className="p-2 text-xs text-rose-300">{feed.error} <button type="button" className="underline" onClick={feed.retry}>Retry</button></p>}
        {feed.loading ? <p role="status" className="p-2 text-xs text-zinc-400">Loading notifications…</p>
          : feed.error && filteredNotifications.length === 0 ? null : filteredNotifications.length === 0 ? (
          <div className="py-12 px-6 flex flex-col items-center justify-center text-center gap-2.5">
            <div className="w-11 h-11 rounded-2xl bg-[#000000] border border-[#18181b] flex items-center justify-center text-zinc-400">
              <BellOff className="w-[22px] h-[22px]" aria-hidden="true" />
            </div>
            <div className="flex flex-col gap-0.5">
              <p className="text-[14px] font-bold text-zinc-300">
                {filter === 'unread' ? 'No unread notifications' : 'No notifications'}
              </p>
              <p className="text-[12.5px] font-medium text-textSubtle">
                You&apos;re caught up with all your deadlines.
              </p>
            </div>
          </div>
        ) : (
          filteredNotifications.map((n) => {
            const meta = getTypeMeta(n.type);
            return (
              <div
                key={n.id}
                onClick={() => {
                  if (!n.read && !feed.busy && !feed.loading) void feed.toggle(n);
                }}
                className={`p-3 px-3.5 rounded-xl transition-all cursor-pointer flex items-start gap-3 group relative ${
                  !n.read
                    ? 'bg-[#111114] hover:bg-[#18181c] border border-[#1f1f24] hover:border-zinc-700/60 shadow-sm'
                    : 'bg-transparent hover:bg-[#101013] border border-transparent hover:border-[#18181b] opacity-65 hover:opacity-100'
                }`}
              >
                {/* Category Icon */}
                <div
                  className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 mt-0.5 border ${meta.badge}`}
                >
                  <meta.Icon className="w-4 h-4" aria-hidden="true" />
                </div>

                {/* Content with comfortable typography */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <h4
                      className={`text-[13.5px] font-bold truncate leading-snug ${
                        !n.read ? 'text-white' : 'text-zinc-300'
                      }`}
                    >
                      {n.title}
                    </h4>
                    <span className="text-[11.5px] font-medium text-textSubtle shrink-0">
                      {n.timestamp}
                    </span>
                  </div>

                  <p className="text-[12.5px] font-medium text-zinc-400 line-clamp-2 mt-1 leading-relaxed">
                    {n.message}
                  </p>

                  {/* Inline Action Link */}
                  {n.actionLabel && (
                    <div className="mt-1.5 flex items-center gap-2">
                      <button type="button" disabled={feed.busy || feed.loading} onClick={(e) => { e.stopPropagation(); void feed.open(n); }}
                        className="flex items-center gap-1 text-[12px] font-semibold text-sky-400 hover:text-sky-300 hover:underline">
                        {n.actionLabel}
                        <ArrowRight className="w-[11px] h-[11px]" aria-hidden="true" />
                      </button>
                      {n.subject && (
                        <span className="text-[11.5px] text-zinc-400 font-medium">• {n.subject}</span>
                      )}
                    </div>
                  )}
                </div>

                {/* Right Actions: Unread dot / Dismiss */}
                <div className="flex items-center gap-1 shrink-0 self-center">
                  {!n.read && (
                    <span className="w-2 h-2 rounded-full bg-[#38bdf8] group-hover:hidden" />
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void feed.dismiss(n);
                    }}
                    disabled={feed.busy || feed.loading}
                    aria-label="Dismiss notification"
                    className="opacity-70 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 p-1 text-zinc-400 hover:text-white rounded transition-all cursor-pointer"
                    title="Dismiss"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Footer link to full screen (True dark theme) */}
      {onNavigateToNotifications && (
        <div className="p-3 px-3.5 border-t border-[#18181b] bg-[#050507]">
          <button
            type="button"
            onClick={() => {
              onNavigateToNotifications();
              onClose();
            }}
            className="w-full py-2.5 px-3.5 rounded-xl text-[13px] font-bold text-zinc-300 hover:text-black bg-[#101013] hover:bg-white border border-[#202025] hover:border-white transition-all flex items-center justify-center gap-2 cursor-pointer group shadow-sm"
          >
            <span>Open Full Notifications Screen</span>
            <ArrowRight
              className="w-3.5 h-3.5 text-textSubtle group-hover:text-black group-hover:translate-x-0.5 transition-all"
              aria-hidden="true"
            />
          </button>
        </div>
      )}
    </div>
  );
}
