import React, { useEffect, useMemo, useState } from 'react';
import { formatStartsIn } from '@/lib/workspace/dates';
import type { DashboardViewProps } from './DashboardView';
import { KpiCards } from './KpiCards';
import { TodayClassesFullWidth } from './TodayClassesFullWidth';
import { TodayTasks } from './TodayTasks';


export const DashboardStepVariant: React.FC<DashboardViewProps> = ({
  date, onOpenNewTask, onSelectTask, onSelectExam, onSelectSession, onToggleTask,
  onNavigateToCalendar, onNavigateToTasks, exams, tasks, classes, pending, completed,
}) => {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  const liveClasses = useMemo(
    () =>
      classes.map((item) => {
        if (!item.startsAt || !item.endsAt) return item;
        const startMs = Date.parse(item.startsAt);
        const endMs = Date.parse(item.endsAt);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return item;
        const status: typeof item.status =
          endMs <= nowMs ? 'past' : startMs <= nowMs ? 'current' : 'upcoming';
        return {
          ...item,
          status,
          startsIn: status === 'upcoming' ? formatStartsIn(item.startsAt, nowMs) : undefined,
        };
      }),
    [classes, nowMs],
  );

  const exam = exams[0];
  const session =
    liveClasses.find((item) => item.status === 'current') ??
    liveClasses.find((item) => item.status === 'upcoming');

  return (
    <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 sm:py-8 pb-24 md:pb-10 flex flex-col gap-6 sm:gap-8 w-full scrollbar-hide font-jakarta relative z-10">
      {/* Kept exclusively from the original dashboard: Top 3 KPI Cards */}
      <KpiCards
        exam={exam} session={session} pending={pending} completed={completed}
        dueToday={tasks.filter(item => !item.completed).length}
        urgent={tasks.filter(item => !item.completed && item.priority === 'High').length}
        onSelectExam={() => exam ? onSelectExam(exam) : onNavigateToCalendar()}
        onSelectSession={() => session ? onSelectSession(session) : onNavigateToCalendar()}
        onNavigateToTasks={onNavigateToTasks}
      />
      {/* 2-Column Academic Command Deck: 62.5% Today's Schedule, 37.5% Today's Tasks */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,5fr)_minmax(0,3fr)] gap-5 sm:gap-6 w-full items-start">
        {/* Left: Today's Schedule */}
        <div className="w-full flex flex-col gap-4 min-w-0">
          <TodayClassesFullWidth classes={liveClasses}
            onSelectSession={onSelectSession}
            onViewCalendar={onNavigateToCalendar}
          />
        </div>

        {/* Right: Today's Tasks */}
        <div className="w-full flex flex-col gap-4 min-w-0">
          <TodayTasks
            today={date}
            onSelectTask={onSelectTask}
            onViewAllTasks={onNavigateToTasks}
            onOpenNewTask={onOpenNewTask}
            tasks={tasks} onToggleTask={onToggleTask}
          />
        </div>
      </div>
    </div>
  );
};
