'use client';

import { useRouter } from 'next/navigation';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Bell,
  BellOff,
  CheckCheck,
  CheckCircle2,
  Clock,
  FilterX,
  Mail,
  MailCheck,
  Search,
  SearchX,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { notificationGroups as groups, type NotificationItem } from '@/lib/workspace/notifications';
import { useWorkspace } from '../workspace/WorkspaceContext';

export function NotificationsView() {
  const router = useRouter();
  const { notifications: feed } = useWorkspace();
  const onBack = () => router.push('/dashboard');
  const onOpenPreferences = () => router.push('/settings?notifications=1');
  const { items: filteredNotifications, unreadCount, filter: filterType, search: searchQuery, setSearch: setSearchQuery,
    changeFilter: handleFilterChange, open: handleActionClick, markAll: markAllAsRead, toggle: toggleReadStatus,
    dismiss: removeNotification, loading, error, busy, retry, page, hasNext, setPage } = feed;

  const getTypeMeta = (type: NotificationItem['type']) => {
    switch (type) {
      case 'exam':
        return {
          Icon: AlertCircle,
          badgeColor: 'text-rose-400 bg-rose-500/10 border-rose-500/30',
          accentColor: '#f43f5e',
          label: 'Exam Alert',
        };
      case 'task':
        return {
          Icon: CheckCircle2,
          badgeColor: 'text-sky-400 bg-sky-500/10 border-sky-500/30',
          accentColor: '#38bdf8',
          label: 'Assignment',
        };
      case 'session':
        return {
          Icon: Clock,
          badgeColor: 'text-emerald-400 bg-emerald-500/10 border-emerald-500/30',
          accentColor: '#34d399',
          label: 'Class & Lab',
        };
      default:
        return { Icon: Bell, badgeColor: 'text-zinc-300 border-borderPanel', label: 'Reminder' };
    }
  };

  return (
    <div id="page-notifications" className="flex flex-col h-full w-full overflow-hidden text-zinc-200">
      {/* Top Header */}
      <header className="flex-wrap px-4 sm:px-8 pt-5 sm:pt-8 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-borderPanel bg-panel/85 backdrop-blur-md sticky top-0 z-10">
        <div className="flex items-center gap-3 sm:gap-4">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label="Return to previous view"
              className="p-2 sm:p-2.5 rounded-xl border border-[#24242a] bg-[#0d0d10] hover:bg-[#16161c] text-zinc-300 hover:text-white transition-all shadow-sm flex items-center justify-center cursor-pointer group shrink-0"
              title="Return to Dashboard"
            >
              <ArrowLeft
                className="w-[18px] h-[18px] group-hover:-translate-x-0.5 transition-transform"
                aria-hidden="true"
              />
            </button>
          )}
          <div>
            <div className="flex items-center gap-3 flex-wrap mb-2">
              <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none">
                Notifications
              </h1>
              {unreadCount > 0 && (
                <span className="px-3 py-1 rounded-full text-xs font-bold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30 shadow-sm">
                  {unreadCount} unread
                </span>
              )}
            </div>
            <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
              Reminders for upcoming exams, assignments, and classes.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3 shrink-0 flex-wrap">
          {unreadCount > 0 && (
            <button
              type="button"
              onClick={() => void markAllAsRead()}
              disabled={busy || loading}
              className="px-4 py-2.5 rounded-full border border-[#272730] bg-cardHover hover:bg-[#27272a] text-zinc-200 hover:text-white text-sm font-bold transition-all shadow-sm flex items-center gap-2 cursor-pointer active:scale-95"
            >
              <CheckCheck className="w-4 h-4 text-emerald-400" aria-hidden="true" />
              <span>Mark all as read</span>
            </button>
          )}

          {onOpenPreferences && (
            <button
              type="button"
              onClick={onOpenPreferences}
              aria-label="Notification settings"
              className="p-2.5 rounded-full border border-[#272730] bg-cardHover hover:bg-[#27272a] text-zinc-400 hover:text-white transition-colors cursor-pointer"
              title="Notification Settings"
            >
              <SlidersHorizontal className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </header>

      {/* Main Content Area */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-5 sm:py-6 pb-20 md:pb-8 flex flex-col gap-6 scrollbar-hide max-w-5xl mx-auto w-full">
        {/* Filter Pills & Instant Search Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
          <div className="flex items-center gap-2.5 sm:gap-3 overflow-x-auto pb-2 sm:pb-0 scrollbar-hide py-1">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'unread', label: 'Unread Only' },
                { id: 'exam', label: 'Exams' },
                { id: 'task', label: 'Assignments' },
                { id: 'session', label: 'Classes' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => handleFilterChange(tab.id)}
                aria-pressed={filterType === tab.id}
                className={`h-[44px] sm:h-[48px] px-5 sm:px-6 rounded-full text-[14.5px] sm:text-[15.5px] font-bold tracking-tight transition-all shrink-0 cursor-pointer shadow-sm active:scale-95 flex items-center justify-center ${
                  filterType === tab.id
                    ? 'bg-white text-black shadow-lg ring-1 ring-white/20'
                    : 'bg-[#101014] hover:bg-[#181820] text-zinc-300 hover:text-white border border-[#272730] hover:border-zinc-400'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Search */}
          <div className="relative min-w-[250px] sm:min-w-[300px]">
            <input
              type="text"
              aria-label="Search notifications"
              maxLength={120}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search notifications..."
              className="w-full h-[44px] sm:h-[48px] bg-[#0c0c0f] border border-[#24242e] focus:border-zinc-300 rounded-2xl px-4 pl-11 pr-10 text-[14px] sm:text-[14.5px] text-white placeholder:text-textSubtle outline-none transition-colors shadow-sm"
            />
            <Search
              className="w-[18px] h-[18px] absolute left-3.5 top-1/2 -translate-y-1/2 text-textSubtle pointer-events-none"
              aria-hidden="true"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear notification search"
                className="absolute right-3.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-white transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {/* Notifications Timeline Groups */}
        {error && <p role="alert" className="text-sm text-rose-300">{error} <button type="button" className="underline" onClick={retry}>Retry</button></p>}
        {loading ? <p role="status" className="text-sm text-zinc-400">Loading notifications…</p>
          : error && filteredNotifications.length === 0 ? null
          : filteredNotifications.length === 0 ? (
          <div className="rounded-3xl border border-[#1f1f25] bg-[#0a0a0d] py-16 sm:py-20 px-6 sm:px-12 text-center flex flex-col items-center justify-center my-6 animate-in fade-in duration-200 shadow-xl">
            {filterType === 'all' && !searchQuery.trim() ? (
              <>
                <div className="w-16 h-16 rounded-2xl bg-[#141418] border border-[#25252c] flex items-center justify-center text-zinc-300 mb-4 shadow-inner ring-1 ring-white/5">
                  <BellOff className="w-8 h-8 text-zinc-400" aria-hidden="true" />
                </div>
                <h3 className="text-xl sm:text-xl font-bold text-white mb-2 tracking-tight">
                  No notifications right now
                </h3>
                <p className="text-[14.5px] sm:text-[15px] text-zinc-400 max-w-md mb-6 leading-relaxed">
                  Upcoming exams, assignments, and classes will appear here when reminders are due.
                </p>
                {onBack && (
                  <button
                    type="button"
                    onClick={onBack}
                    className="px-6 sm:px-7 py-2.5 bg-[#18181e] hover:bg-[#22222a] text-zinc-100 hover:text-white border border-[#2b2b34] hover:border-zinc-500 rounded-xl text-[14px] font-bold transition-all shadow-md cursor-pointer active:scale-95 flex items-center gap-2"
                  >
                    <ArrowLeft className="w-4 h-4" aria-hidden="true" />
                    <span>Return to Dashboard</span>
                  </button>
                )}
              </>
            ) : searchQuery.trim() ? (
              <>
                <div className="w-16 h-16 rounded-2xl bg-[#141418] border border-[#25252c] flex items-center justify-center text-zinc-300 mb-4 shadow-inner">
                  <SearchX className="w-8 h-8 text-zinc-400" aria-hidden="true" />
                </div>
                <h3 className="text-xl sm:text-xl font-bold text-white mb-2 tracking-tight">
                  No notifications matching &ldquo;{searchQuery}&rdquo;
                </h3>
                <p className="text-[14.5px] sm:text-[15px] text-zinc-400 max-w-md mb-6 leading-relaxed">
                  We couldn&apos;t find any notification matching that search query. Try adjusting your query or reset filters.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    handleFilterChange('all');
                  }}
                  className="px-6 sm:px-7 py-2.5 bg-[#18181e] hover:bg-[#22222a] text-zinc-100 hover:text-white border border-[#2b2b34] hover:border-zinc-500 rounded-xl text-[14px] font-bold transition-all shadow-md cursor-pointer active:scale-95"
                >
                  Clear Search
                </button>
              </>
            ) : filterType === 'unread' ? (
              <>
                <div className="w-16 h-16 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400 mb-4 shadow-inner ring-1 ring-emerald-500/20">
                  <CheckCheck className="w-8 h-8 text-emerald-400" aria-hidden="true" />
                </div>
                <h3 className="text-xl sm:text-xl font-bold text-white mb-2 tracking-tight">
                  You&apos;re all caught up!
                </h3>
                <p className="text-[14.5px] sm:text-[15px] text-zinc-400 max-w-md mb-6 leading-relaxed">
                  You have no unread reminders in this view.
                </p>
                <button
                  type="button"
                  onClick={() => handleFilterChange('all')}
                  className="px-6 sm:px-7 py-2.5 bg-[#18181e] hover:bg-[#22222a] text-zinc-100 hover:text-white border border-[#2b2b34] hover:border-zinc-500 rounded-xl text-[14px] font-bold transition-all shadow-md cursor-pointer active:scale-95"
                >
                  View All Notifications
                </button>
              </>
            ) : (
              <>
                <div className="w-16 h-16 rounded-2xl bg-[#141418] border border-[#25252c] flex items-center justify-center text-zinc-400 mb-4 shadow-inner">
                  <FilterX className="w-8 h-8" aria-hidden="true" />
                </div>
                <h3 className="text-xl sm:text-xl font-bold text-white mb-2 tracking-tight">
                  No notifications in this category
                </h3>
                <p className="text-[14.5px] sm:text-[15px] text-zinc-400 max-w-md mb-6 leading-relaxed">
                  There are no notifications matching your selected filter right now.
                </p>
                <button
                  type="button"
                  onClick={() => handleFilterChange('all')}
                  className="px-6 sm:px-7 py-2.5 bg-[#18181e] hover:bg-[#22222a] text-zinc-100 hover:text-white border border-[#2b2b34] hover:border-zinc-500 rounded-xl text-[14px] font-bold transition-all shadow-md cursor-pointer active:scale-95"
                >
                  View All Notifications
                </button>
              </>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-7">
            {groups.map((group) => {
              const groupItems = filteredNotifications.filter((n) => n.dateGroup === group);
              if (groupItems.length === 0) return null;

              return (
                <section key={group} className="flex flex-col gap-3">
                  <div className="flex items-center gap-3 px-1">
                    <h2 className="text-[11.5px] font-bold text-zinc-400 uppercase tracking-widest font-mono">
                      {group}
                    </h2>
                    <div className="h-px flex-1 bg-[#1c1c22]" />
                    <span className="text-[11px] font-medium text-textSubtle">
                      {groupItems.length} item{groupItems.length !== 1 ? 's' : ''}
                    </span>
                  </div>

                  <div className="flex flex-col gap-2.5">
                    {groupItems.map((n) => {
                      const meta = getTypeMeta(n.type);

                      return (
                        <div
                          key={n.id}
                          className={`rounded-2xl border p-4 sm:p-5 transition-all group flex flex-col sm:flex-row sm:items-start justify-between gap-4 ${
                            !n.read
                              ? 'bg-[#0c0c10] border-[#292934] shadow-sm'
                              : 'bg-[#08080a] border-[#1a1a20] opacity-80 hover:opacity-100 hover:border-[#2a2a32]'
                          }`}
                        >
                          {/* Main Left Content */}
                          <div className="flex items-start gap-4 min-w-0 flex-1">
                            {/* Icon badge */}
                            <div
                              className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border mt-0.5 shadow-inner ${meta.badgeColor}`}
                            >
                              <meta.Icon className="w-[19px] h-[19px]" aria-hidden="true" />
                            </div>

                            <div className="min-w-0 flex-1">
                              {/* Header Meta */}
                              <div className="flex items-center gap-2 flex-wrap mb-1">
                                <span
                                  className={`text-[10.5px] font-bold px-2 py-0.5 rounded-full border ${meta.badgeColor}`}
                                >
                                  {meta.label}
                                </span>
                                {n.subject && (
                                  <span className="text-[11px] font-bold text-zinc-400 bg-[#141418] px-2 py-0.5 rounded border border-[#222228]">
                                    {n.subject}
                                  </span>
                                )}
                                <span className="text-[11px] font-medium text-textSubtle">
                                  {n.timestamp}
                                </span>
                                {!n.read && (
                                  <span className="w-2 h-2 rounded-full bg-cyan-400 ml-auto sm:ml-0" />
                                )}
                              </div>

                              {/* Title */}
                              <h3
                                className={`text-[15px] font-bold tracking-tight ${
                                  !n.read ? 'text-white' : 'text-zinc-300'
                                }`}
                              >
                                {n.title}
                              </h3>

                              {/* Body Message */}
                              <p className="text-[13px] text-zinc-400 mt-1 leading-relaxed">
                                {n.message}
                              </p>
                            </div>
                          </div>

                          {/* Right Actions */}
                          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0 self-start sm:self-center w-full sm:w-auto justify-end pt-2 sm:pt-0 border-t border-[#1a1a20] sm:border-t-0">
                            {n.actionLabel && (
                              <button
                                type="button"
                                onClick={() => void handleActionClick(n)}
                                disabled={busy || loading}
                                className="px-3.5 py-1.5 bg-[#16161c] hover:bg-[#202028] text-white border border-[#2a2a34] rounded-lg text-[12px] font-bold transition-all shadow-sm active:scale-95 cursor-pointer flex items-center gap-1.5"
                              >
                                <span>{n.actionLabel}</span>
                                <ArrowRight className="w-[13px] h-[13px]" aria-hidden="true" />
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() => void toggleReadStatus(n)}
                              disabled={busy || loading}
                              aria-label={n.read ? 'Mark notification as unread' : 'Mark notification as read'}
                              className="w-8 h-8 rounded-lg border border-[#222228] bg-[#101014] hover:bg-[#181820] text-zinc-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer"
                              title={n.read ? 'Mark as unread' : 'Mark as read'}
                            >
                              {n.read ? (
                                <Mail className="w-[15px] h-[15px]" aria-hidden="true" />
                              ) : (
                                <MailCheck className="w-[15px] h-[15px]" aria-hidden="true" />
                              )}
                            </button>

                            <button
                              type="button"
                              onClick={() => void removeNotification(n)}
                              disabled={busy || loading}
                              aria-label="Dismiss notification"
                              className="w-8 h-8 rounded-lg border border-[#222228] bg-[#101014] hover:bg-rose-950/20 text-zinc-400 hover:text-rose-400 hover:border-rose-900/40 flex items-center justify-center transition-colors cursor-pointer"
                              title="Dismiss"
                            >
                              <X className="w-[15px] h-[15px]" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              );
            })}
          </div>
        )}
        {(page > 0 || hasNext) && (
          <nav aria-label="Notification pages" className="flex items-center justify-end gap-4 text-sm text-zinc-300">
            <button type="button" disabled={page === 0 || loading} onClick={() => setPage(page - 1)} className="disabled:opacity-50">Previous</button>
            <span>Page {page + 1}</span>
            <button type="button" disabled={!hasNext || loading} onClick={() => setPage(page + 1)} className="disabled:opacity-50">Next</button>
          </nav>
        )}
      </div>
    </div>
  );
}
