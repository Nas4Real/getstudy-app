import type { FC } from 'react';
import { Plus } from 'lucide-react';
import { NotificationBell } from '../notifications/NotificationBell';
import type { NotificationFeed } from '../notifications/useNotifications';
import { DashboardStepVariant } from './DashboardStepVariant';
import type { SessionData, SessionDetailSection, TaskData, ExamData } from '../../types';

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
  onSelectSession: (session: SessionData, section?: SessionDetailSection) => void;
  onToggleTask: (task: TaskData) => void;
  onNavigateToCalendar: () => void;
  onNavigateToTasks: () => void;
  notifications: NotificationFeed;
  onNavigateToNotifications: () => void;
}

export const DashboardView: FC<DashboardViewProps> = (props) => {
  const { onOpenNewTask } = props;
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
      <header className="px-4 sm:px-8 pt-5 sm:pt-8 pb-4 sm:pb-5 shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] bg-black/95 sticky top-0 z-30">
        <div>
          <h1 className="text-[30px] sm:text-[34px] font-extrabold tracking-[-0.025em] text-white leading-none mb-2">
            Overview
          </h1>
          <p className="text-[15.5px] font-medium text-zinc-200 leading-snug">
            Your daily schedule, urgent deadlines, and academic overview.
          </p>
        </div>

        <div className="flex items-center gap-3 sm:gap-4 flex-wrap">
          <NotificationBell />

          <button
            type="button"
            onClick={onOpenNewTask}
            className="bg-white hover:bg-zinc-200 text-black px-5 sm:px-6 py-2.5 rounded-full text-sm font-bold flex items-center gap-2 transition-all shadow-sm active:scale-95 cursor-pointer"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            <span>New Task</span>
          </button>
        </div>
      </header>

      {/* Main Content Area — Locked to New Variant */}
      <DashboardStepVariant {...props} />
    </div>
  );
};
