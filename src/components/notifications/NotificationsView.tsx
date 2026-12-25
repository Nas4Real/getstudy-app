'use client';

import { useRouter } from 'next/navigation';
import {
  ArrowLeft,
  ArrowRight,
  BellOff,
  CheckCheck,
  FilterX,
  Mail,
  MailCheck,
  Megaphone,
  Search,
  SearchX,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  notificationGroups as groups,
  type NotificationFilter,
  type NotificationItem,
} from '@/lib/workspace/notifications';
import { FOCUS_RING, NUMERAL_STYLE, SANS_STYLE, SECONDARY_PILL } from '../common/uiTokens';
import { useWorkspace } from '../workspace/WorkspaceContext';

function getTypeMeta(type: NotificationItem['type']) {
  switch (type) {
    case 'exam':
      return {
        label: 'Exam',
        bar: 'bg-rose-400',
        labelColor: 'text-rose-400',
      };
    case 'task':
      return {
        label: 'Task',
        bar: 'bg-sky-400',
        labelColor: 'text-sky-400',
      };
    case 'session':
      return {
        label: 'Class',
        bar: 'bg-emerald-400',
        labelColor: 'text-emerald-400',
      };
    case 'announcement':
      return {
        label: 'Announcement',
        bar: 'bg-amber-400',
        labelColor: 'text-amber-400',
      };
    default:
      return {
        label: 'Update',
        bar: 'bg-zinc-400',
        labelColor: 'text-zinc-300',
      };
  }
}

export function NotificationsView() {
  const router = useRouter();
  const { notifications: feed } = useWorkspace();
  const onBack = () => router.push('/dashboard');
  const onOpenPreferences = () => router.push('/settings?notifications=1');
  const {
    items: filteredNotifications,
    unreadCount,
    counts,
    filter: filterType,
    search: searchQuery,
    setSearch: setSearchQuery,
    changeFilter: handleFilterChange,
    open: handleActionClick,
    markAll: markAllAsRead,
    toggle: toggleReadStatus,
    dismiss: removeNotification,
    loading,
    error,
    busy,
    retry,
    page,
    hasNext,
    setPage,
  } = feed;

  const tabs: {
    id: NotificationFilter;
    label: string;
    count?: number;
  }[] = [
    { id: 'all', label: 'All', count: counts.all },
    { id: 'unread', label: 'Unread', count: counts.unread },
    { id: 'announcement', label: 'Announcements', count: counts.announcement },
    { id: 'exam', label: 'Exams', count: counts.exam },
    { id: 'task', label: 'Tasks', count: counts.task },
    { id: 'session', label: 'Classes' },
  ];

  const renderEmptyContent = () => {
    if (filterType === 'all' && !searchQuery.trim()) {
      return (
        <>
          <div className="w-16 h-16 rounded-2xl bg-white/[0.04] border border-white/[0.09] flex items-center justify-center text-zinc-200 mb-5 shadow-inner">
            <BellOff className="w-7 h-7" aria-hidden="true" />
          </div>
          <h3 className="text-2xl sm:text-[26px] font-bold text-white mb-3 tracking-tight">
            No notifications right now
          </h3>
          <p className="text-[16.5px] sm:text-[17.5px] font-medium text-zinc-200 max-w-md mb-8 leading-relaxed">
            Upcoming exams, tasks, classes, and announcements will appear here.
          </p>
          <button
            type="button"
            onClick={onBack}
            className="px-7 py-3.5 bg-white hover:bg-zinc-200 text-black rounded-full text-[15.5px] sm:text-base font-bold transition-all shadow-md cursor-pointer active:scale-95 inline-flex items-center gap-2"
          >
            <ArrowLeft className="w-[18px] h-[18px]" aria-hidden="true" />
            <span>Return to Dashboard</span>
          </button>
        </>
      );
    }

    if (searchQuery.trim()) {
      return (
        <>
          <div className="w-16 h-16 rounded-2xl bg-white/[0.04] border border-white/[0.09] flex items-center justify-center text-zinc-200 mb-5 shadow-inner">
            <SearchX className="w-7 h-7" aria-hidden="true" />
          </div>
          <h3 className="text-2xl sm:text-[26px] font-bold text-white mb-3 tracking-tight">
            No notifications matching &ldquo;{searchQuery}&rdquo;
          </h3>
          <p className="text-[16.5px] sm:text-[17.5px] font-medium text-zinc-200 max-w-md mb-8 leading-relaxed">
            Try another keyword or clear your active filter.
          </p>
          <button
            type="button"
            onClick={() => {
              setSearchQuery('');
              handleFilterChange('all');
            }}
            className="px-7 py-3.5 bg-white hover:bg-zinc-200 text-black rounded-full text-[15.5px] sm:text-base font-bold transition-all shadow-md cursor-pointer active:scale-95"
          >
            Clear Search
          </button>
        </>
      );
    }

    if (filterType === 'unread') {
      return (
        <>
          <div className="w-16 h-16 rounded-2xl bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-center text-emerald-400 mb-5 shadow-inner">
            <CheckCheck className="w-7 h-7" aria-hidden="true" />
          </div>
          <h3 className="text-2xl sm:text-[26px] font-bold text-white mb-3 tracking-tight">
            All caught up
          </h3>
          <p className="text-[16.5px] sm:text-[17.5px] font-medium text-zinc-200 max-w-md mb-8 leading-relaxed">
            You have no unread notifications.
          </p>
          <button
            type="button"
            onClick={() => handleFilterChange('all')}
            className="px-7 py-3.5 bg-white hover:bg-zinc-200 text-black rounded-full text-[15.5px] sm:text-base font-bold transition-all shadow-md cursor-pointer active:scale-95"
          >
            View All Notifications
          </button>
        </>
      );
    }

    if (filterType === 'announcement') {
      return (
        <>
          <div className="w-16 h-16 rounded-2xl bg-white/[0.04] border border-white/[0.09] flex items-center justify-center text-zinc-200 mb-5 shadow-inner">
            <Megaphone className="w-7 h-7" aria-hidden="true" />
          </div>
          <h3 className="text-2xl sm:text-[26px] font-bold text-white mb-3 tracking-tight">
            No announcements yet
          </h3>
          <p className="text-[16.5px] sm:text-[17.5px] font-medium text-zinc-200 max-w-md mb-8 leading-relaxed">
            Product updates and important notices will appear here.
          </p>
          <button
            type="button"
            onClick={() => handleFilterChange('all')}
            className="px-7 py-3.5 bg-white hover:bg-zinc-200 text-black rounded-full text-[15.5px] sm:text-base font-bold transition-all shadow-md cursor-pointer active:scale-95"
          >
            View All Notifications
          </button>
        </>
      );
    }

    return (
      <>
        <div className="w-16 h-16 rounded-2xl bg-white/[0.04] border border-white/[0.09] flex items-center justify-center text-zinc-200 mb-5 shadow-inner">
          <FilterX className="w-7 h-7" aria-hidden="true" />
        </div>
        <h3 className="text-2xl sm:text-[26px] font-bold text-white mb-3 tracking-tight">
          No notifications in this category
        </h3>
        <p className="text-[16.5px] sm:text-[17.5px] font-medium text-zinc-200 max-w-md mb-8 leading-relaxed">
          There are no notifications matching your selected filter right now.
        </p>
        <button
          type="button"
          onClick={() => handleFilterChange('all')}
          className="px-7 py-3.5 bg-white hover:bg-zinc-200 text-black rounded-full text-[15.5px] sm:text-base font-bold transition-all shadow-md cursor-pointer active:scale-95"
        >
          View All Notifications
        </button>
      </>
    );
  };

  return (
    <div
      id="page-notifications"
      style={SANS_STYLE}
      className="flex flex-col h-full w-full bg-black text-zinc-200 overflow-hidden font-jakarta"
    >
      {/* Sticky Header */}
      <header className="px-4 sm:px-8 pt-5 sm:pt-8 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-30">
        <div className="flex items-center gap-4 min-w-0">
          <button
            type="button"
            onClick={onBack}
            aria-label="Return to previous view"
            className={`w-11 h-11 rounded-full border border-white/[0.13] bg-white/[0.03] hover:bg-white/[0.09] hover:border-white/25 text-zinc-200 hover:text-white transition-all flex items-center justify-center cursor-pointer group shrink-0 ${FOCUS_RING}`}
            title="Return to Dashboard"
          >
            <ArrowLeft
              className="w-5 h-5 group-hover:-translate-x-0.5 transition-transform"
              aria-hidden="true"
            />
          </button>

          <div className="min-w-0">
            <div className="flex items-center gap-3 flex-wrap mb-1.5">
              <h1 className="text-[32px] sm:text-[36px] font-extrabold tracking-[-0.025em] text-white leading-none">
                Notifications
              </h1>
              {!error && !loading && unreadCount > 0 && (
                <span
                  style={NUMERAL_STYLE}
                  className="px-3.5 py-1 rounded-full text-[13.5px] font-bold tabular-nums bg-sky-500/15 text-sky-300 border border-sky-500/30"
                >
                  {unreadCount} unread
                </span>
              )}
            </div>
            <p className="text-[16px] sm:text-[16.5px] font-medium text-zinc-200 leading-snug">
              Announcements and reminders for your schedule.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3 shrink-0 flex-wrap">
          {unreadCount > 0 && (
            <button
              type="button"
              onClick={() => void markAllAsRead()}
              disabled={busy || loading}
              className={`${SECONDARY_PILL} px-5 py-2.5 text-[14.5px] font-bold`}
            >
              <CheckCheck className="w-[18px] h-[18px] text-emerald-400" aria-hidden="true" />
              <span>Mark all as read</span>
            </button>
          )}

          <button
            type="button"
            onClick={onOpenPreferences}
            aria-label="Notification settings"
            className={`w-11 h-11 rounded-full border border-white/[0.13] bg-white/[0.03] hover:bg-white/[0.09] hover:border-white/25 text-zinc-200 hover:text-white transition-all flex items-center justify-center cursor-pointer ${FOCUS_RING}`}
            title="Notification Settings"
          >
            <SlidersHorizontal className="w-[18px] h-[18px]" aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Stream Body */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 sm:py-8 pb-24 md:pb-12 scrollbar-hide">
        <div className="max-w-5xl mx-auto w-full flex flex-col gap-7">
          {/* Toolbar: Spacious Filter Capsule + Matching Search Box */}
          <div className="flex flex-col 2xl:flex-row 2xl:items-center justify-between gap-3.5">
            <div
              role="group"
              aria-label="Notification filters"
              className="inline-flex flex-wrap items-center gap-1.5 p-1.5 rounded-2xl bg-[#060609] border border-white/[0.12] shadow-[inset_0_1px_0_0_rgba(255,255,255,0.04)]"
            >
              {tabs.map((tab) => {
                const isActive = filterType === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => handleFilterChange(tab.id)}
                    aria-pressed={isActive}
                    className={`px-4 py-2 rounded-xl text-[15px] font-bold whitespace-nowrap transition-colors cursor-pointer inline-flex items-center gap-2 ${FOCUS_RING} ${
                      isActive
                        ? 'bg-white text-black shadow-sm'
                        : 'text-zinc-300 hover:text-white hover:bg-white/[0.07]'
                    }`}
                  >
                    <span>{tab.label}</span>
                    {tab.count !== undefined && !error && !loading && (
                      <span
                        style={NUMERAL_STYLE}
                        className={`text-[13.5px] font-bold tabular-nums ${
                          isActive ? 'text-black/70' : 'text-zinc-400'
                        }`}
                      >
                        {tab.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <div className="relative w-full 2xl:w-[300px] shrink-0">
              <input
                type="text"
                aria-label="Search notifications"
                maxLength={120}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search notifications..."
                className="w-full h-[52px] bg-[#060609] border border-white/[0.12] focus:border-white/35 rounded-2xl px-4 pl-11 pr-10 text-[15px] font-medium text-white placeholder:text-zinc-400 outline-none transition-colors shadow-[inset_0_1px_0_0_rgba(255,255,255,0.04)]"
              />
              <Search
                className="w-[18px] h-[18px] absolute left-4 top-1/2 -translate-y-1/2 text-zinc-400 pointer-events-none"
                aria-hidden="true"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear notification search"
                  className="absolute right-3.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-white transition-colors cursor-pointer"
                >
                  <X className="w-[18px] h-[18px]" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          {error && (
            <p role="alert" className="text-[15px] text-rose-300">
              {error}{' '}
              <button type="button" className="underline font-bold" onClick={retry}>
                Retry
              </button>
            </p>
          )}

          {loading ? (
            <div className="rounded-2xl border border-white/[0.09] bg-[#060609] px-6 py-10 text-center">
              <p role="status" className="text-[16px] font-medium text-zinc-300">
                Loading notifications…
              </p>
            </div>
          ) : error && filteredNotifications.length === 0 ? null : filteredNotifications.length === 0 ? (
            <div className="rounded-2xl border border-white/[0.09] bg-[#060609] shadow-[0_20px_40px_-15px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.06)] py-16 sm:py-20 px-6 sm:px-10 text-center flex flex-col items-center justify-center">
              {renderEmptyContent()}
            </div>
          ) : (
            <div className="flex flex-col gap-8">
              {groups.map((group) => {
                const groupItems = filteredNotifications.filter((n) => n.dateGroup === group);
                if (groupItems.length === 0) return null;

                return (
                  <section key={group} className="flex flex-col gap-3.5">
                    <div className="flex items-center justify-between gap-3 px-1 pb-2 border-b border-white/[0.09]">
                      <h2 className="text-[14.5px] font-extrabold text-zinc-200 uppercase tracking-[0.08em]">
                        {group}
                      </h2>
                      <span
                        style={NUMERAL_STYLE}
                        className="text-[14px] font-bold text-zinc-400 tabular-nums"
                      >
                        {groupItems.length}
                      </span>
                    </div>

                    <div className="flex flex-col gap-3">
                      {groupItems.map((n) => {
                        const meta = getTypeMeta(n.type);
                        return (
                          <div
                            key={n.id}
                            className={`relative rounded-2xl border px-6 py-5 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-4 overflow-hidden ${
                              !n.read
                                ? 'bg-[#07070B] border-white/[0.14] hover:border-white/[0.24] shadow-[0_14px_32px_-12px_rgba(0,0,0,0.8),inset_0_1px_0_0_rgba(255,255,255,0.05)]'
                                : 'bg-[#050507] border-white/[0.08] opacity-75 hover:opacity-100 hover:border-white/[0.15]'
                            }`}
                          >
                            {!n.read && (
                              <span
                                className={`absolute left-0 top-0 bottom-0 w-[3.5px] ${meta.bar}`}
                                aria-hidden="true"
                              />
                            )}

                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2.5 flex-wrap">
                                <span className={`text-[14px] font-bold ${meta.labelColor}`}>
                                  {meta.label}
                                </span>
                                {n.subject && (
                                  <>
                                    <span className="text-zinc-600" aria-hidden="true">·</span>
                                    <span className="text-[14px] font-semibold text-zinc-300">
                                      {n.subject}
                                    </span>
                                  </>
                                )}
                                <span className="text-zinc-600" aria-hidden="true">·</span>
                                <span
                                  style={NUMERAL_STYLE}
                                  className="text-[14px] font-semibold text-zinc-400 tabular-nums"
                                >
                                  {n.timestamp}
                                </span>
                              </div>

                              <h3
                                className={`text-[18px] sm:text-[19px] font-bold tracking-tight mt-1.5 leading-snug ${
                                  !n.read ? 'text-white' : 'text-zinc-200'
                                }`}
                              >
                                {n.title}
                              </h3>

                              <p className="text-[15.5px] font-medium text-zinc-300 mt-1.5 leading-relaxed">
                                {n.message}
                              </p>
                            </div>

                            <div className="flex items-center gap-2.5 shrink-0 self-end sm:self-center">
                              {n.actionLabel && (
                                <button
                                  type="button"
                                  onClick={() => void handleActionClick(n)}
                                  disabled={busy || loading}
                                  className={`${SECONDARY_PILL} px-4.5 py-2.5 text-[14.5px] font-bold whitespace-nowrap`}
                                >
                                  <span>{n.actionLabel}</span>
                                  <ArrowRight className="w-4 h-4" aria-hidden="true" />
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() => void toggleReadStatus(n)}
                                disabled={busy || loading}
                                aria-label={
                                  n.read
                                    ? 'Mark notification as unread'
                                    : 'Mark notification as read'
                                }
                                className={`w-10 h-10 rounded-full border border-white/[0.13] bg-white/[0.03] hover:bg-white/[0.09] hover:border-white/25 text-zinc-200 hover:text-white flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
                                title={n.read ? 'Mark as unread' : 'Mark as read'}
                              >
                                {n.read ? (
                                  <Mail className="w-[18px] h-[18px]" aria-hidden="true" />
                                ) : (
                                  <MailCheck className="w-[18px] h-[18px]" aria-hidden="true" />
                                )}
                              </button>

                              <button
                                type="button"
                                onClick={() => void removeNotification(n)}
                                disabled={busy || loading}
                                aria-label="Dismiss notification"
                                className={`w-10 h-10 rounded-full border border-white/[0.13] bg-white/[0.03] hover:bg-red-500/15 hover:border-red-500/35 text-zinc-200 hover:text-red-400 flex items-center justify-center transition-colors cursor-pointer ${FOCUS_RING}`}
                                title="Dismiss"
                              >
                                <X className="w-[18px] h-[18px]" aria-hidden="true" />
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
            <nav aria-label="Notification pages" className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={page === 0 || loading}
                onClick={() => setPage(page - 1)}
                className={`${SECONDARY_PILL} px-5 py-2.5 text-[14.5px]`}
              >
                Previous
              </button>
              <span
                style={NUMERAL_STYLE}
                className="text-[15px] font-bold text-zinc-200 tabular-nums px-1.5"
              >
                Page {page + 1}
              </span>
              <button
                type="button"
                disabled={!hasNext || loading}
                onClick={() => setPage(page + 1)}
                className={`${SECONDARY_PILL} px-5 py-2.5 text-[14.5px]`}
              >
                Next
              </button>
            </nav>
          )}
        </div>
      </div>
    </div>
  );
}
