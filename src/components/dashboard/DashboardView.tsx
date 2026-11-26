import { useRef, type FC } from 'react';
import { NotificationDropdown } from '../notifications/NotificationDropdown';
import type { NotificationFeed } from '../notifications/useNotifications';
import { KpiCards } from './KpiCards';
import { UpcomingAssignments } from './UpcomingAssignments';
import { TodayClasses } from './TodayClasses';
import { TodayTasks } from './TodayTasks';
import { MiniCalendar } from './MiniCalendar';
import type { SessionData, TaskData, ExamData } from '../../types';

interface DashboardViewProps {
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
  onNavigateToCalendar: (date?: string) => void;
  onNavigateToTasks: () => void;
  notifications: NotificationFeed;
  onNavigateToNotifications: () => void;
}

export const DashboardView: FC<DashboardViewProps> = ({
  date,
  pending,
  completed,
  classes,
  tasks,
  exams,
  onOpenNewTask,
  onSelectTask,
  onSelectExam,
  onSelectSession,
  onToggleTask,
  onNavigateToCalendar,
  onNavigateToTasks,
  notifications,
  onNavigateToNotifications,
}) => {
  const bell = useRef<HTMLButtonElement>(null);
  const nextExam = exams[0];
  const upcomingSession = classes.find((session) => session.status === 'upcoming');
  const currentSession = classes.find((session) => session.status === 'current');
  const featuredSession = upcomingSession ?? currentSession;

  return (
    <div id="page-dashboard" className="flex flex-col h-full w-full">
      {/* Pinned Top Header */}
      <header className="px-4 sm:px-8 pt-5 sm:pt-8 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-borderPanel bg-panel/85 backdrop-blur-md sticky top-0 z-10">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight leading-none mb-1.5 sm:mb-2">
            Overview
          </h1>
          <p className="text-sm font-medium text-zinc-400">
            Your daily schedule, urgent deadlines, and academic overview.
          </p>
        </div>

        <div className="flex items-center gap-3 sm:gap-4">
          <div className="relative">
            <button
              type="button"
              ref={bell}
              onClick={() => notifications.setVisible((open) => !open)}
              aria-expanded={notifications.visible}
              className="w-10 h-10 rounded-full border transition-colors flex items-center justify-center relative group border-borderPanel bg-cardBg text-zinc-300"
              aria-label="Notifications"
              title={`${notifications.unreadCount} unread notifications`}
            >
              <iconify-icon
                icon="lucide:bell"
                width="16"
                className="transition-transform group-hover:rotate-12 duration-200"
              />
              {notifications.unreadCount > 0 && <span className="absolute top-2.5 right-2.5 size-2 rounded-full bg-red-500" />}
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

      {/* Main Content Area */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 sm:py-8 pb-24 md:pb-10 flex flex-col gap-6 sm:gap-8 w-full scrollbar-hide">
        {/* KPI Cards Row */}
        <KpiCards
          exam={nextExam}
          session={featuredSession}
          classes={classes}
          tasks={tasks}
          pending={pending}
          completed={completed}
          onSelectExam={() => nextExam ? onSelectExam(nextExam) : onNavigateToCalendar()}
          onSelectSession={() => featuredSession ? onSelectSession(featuredSession) : onNavigateToCalendar()}
          onNavigateToTasks={onNavigateToTasks}
        />

        {/* Content Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 w-full items-start">
          <div className="col-span-1 lg:col-span-6 flex flex-col gap-6">
            <TodayClasses
              onSelectSession={onSelectSession}
              onViewCalendar={() => onNavigateToCalendar()}
              classes={classes}
            />
            <TodayTasks
              onSelectTask={onSelectTask}
              onViewAllTasks={onNavigateToTasks}
              onOpenNewTask={onOpenNewTask}
              onToggleTask={onToggleTask}
              tasks={tasks}
            />
          </div>

          <div className="col-span-1 lg:col-span-6 flex flex-col gap-6">
            <UpcomingAssignments
              onSelectExam={onSelectExam}
              onViewAllTasks={() => onNavigateToCalendar()}
              exams={exams}
            />
            <MiniCalendar date={date} exams={exams} tasks={tasks} onSelectDate={onNavigateToCalendar} />
          </div>
        </div>
      </div>
    </div>
  );
};
