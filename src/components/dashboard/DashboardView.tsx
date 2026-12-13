import { useRef, type FC } from 'react';
import { NotificationDropdown } from '../notifications/NotificationDropdown';
import type { NotificationFeed } from '../notifications/useNotifications';
import { DashboardStepVariant } from './DashboardStepVariant';
import type { SessionData, TaskData, ExamData } from '../../types';

export interface DashboardViewProps {
  date: string;
  pending: number;
  completed: number;
  classes: SessionData[];
  tasks: TaskData[];
  exams: ExamData[];
  onOpenNewTask: () => void;
  onSelectTask: (task: TaskData) => void;
  onSelectExam: (exam: ExamData) => void;
  onSelectSession: (session: SessionData) => void;
  onToggleTask: (task: TaskData) => void;
  onNavigateToCalendar: () => void;
  onNavigateToTasks: () => void;
  notifications: NotificationFeed;
  onNavigateToNotifications: () => void;
}

export const DashboardView: FC<DashboardViewProps> = (props) => {
  const { onOpenNewTask, notifications, onNavigateToNotifications } = props;
  const bell = useRef<HTMLButtonElement>(null);
  const { unreadCount, visible: isNotificationsOpen } = notifications;
  return (
    <div
      id="page-dashboard"
      style={{ fontFamily: '"Plus Jakarta Sans", sans-serif' }}
      className="flex flex-col h-full w-full bg-black relative overflow-hidden font-jakarta"
    >
      {/* Subtle Background Architectural Blueprint Grid (Matching Landing Page) */}
      <div className="absolute inset-0 pointer-events-none overflow-hidden -z-10">
        <div
          className="absolute inset-0 opacity-[0.03]"
          style={{
            backgroundImage: `
              linear-gradient(to right, rgba(255, 255, 255, 0.08) 1px, transparent 1px),
              linear-gradient(to bottom, rgba(255, 255, 255, 0.08) 1px, transparent 1px)
            `,
            backgroundSize: '64px 64px',
          }}
        />
      </div>

      {/* Pinned Top Header */}
      <header className="px-4 sm:px-8 pt-5 sm:pt-8 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-20">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight leading-none mb-1.5 sm:mb-2">
            Overview
          </h1>
          <p className="text-sm font-medium text-zinc-400">
            Your daily schedule, urgent deadlines, and academic overview.
          </p>
        </div>

        <div className="flex items-center gap-3 sm:gap-4 flex-wrap">
          <div className="relative">
            <button
              type="button"
              ref={bell}
              aria-expanded={isNotificationsOpen}
              onClick={() => notifications.setVisible((prev) => !prev)}
              className={`w-10 h-10 rounded-full border transition-all flex items-center justify-center relative group cursor-pointer ${
                isNotificationsOpen
                  ? 'border-[#38bdf8] bg-white/[0.10] text-white'
                  : 'border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.07] text-zinc-300 hover:text-white hover:border-white/20'
              }`}
              aria-label="Notifications"
              title={unreadCount > 0 ? `${unreadCount} unread notifications` : 'Notifications'}
            >
              <iconify-icon
                icon="lucide:bell"
                width="16"
                className="transition-transform group-hover:rotate-12 duration-200"
              />
              {unreadCount > 0 && (
                <span className="absolute top-2.5 right-2.5 w-2 h-2 rounded-full bg-red-500 border border-cardBg" />
              )}
            </button>

            {notifications.visible && <NotificationDropdown feed={notifications} trigger={bell}
              onClose={() => notifications.setVisible(false)} onNavigateToNotifications={onNavigateToNotifications} />}
          </div>

          <button
            type="button"
            onClick={onOpenNewTask}
            className="bg-white hover:bg-zinc-200 text-black px-5 sm:px-6 py-2.5 rounded-full text-sm font-bold flex items-center gap-2 transition-all shadow-sm active:scale-95 cursor-pointer"
          >
            <iconify-icon icon="lucide:plus" width="16" />
            <span>New Task</span>
          </button>
        </div>
      </header>

      {/* Main Content Area — Locked to New Variant */}
      <DashboardStepVariant {...props} />
    </div>
  );
};
