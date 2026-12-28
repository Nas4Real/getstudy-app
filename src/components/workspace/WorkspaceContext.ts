'use client';

import { createContext, useContext } from 'react';
import type { NotificationFeed } from '@/components/notifications/useNotifications';
import type { ToastOptions, ToastTone } from '@/components/common/ToastContext';
import type { SubjectRow } from '@/lib/workspace/data';
import type { WorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';

interface WorkspaceContextValue {
  user: WorkspaceUser;
  subjects: SubjectRow[];
  zone: string;
  notifications: NotificationFeed;
  refreshSubjects: () => void;
  refreshZone: () => void;
  refreshReminders: () => void;
  invalidateCache: (prefixes: readonly string[]) => void;
  setPendingTasks: (count: number) => void;
  setDueCards: (count: number) => void;
  notify: (message: string, toneOrOptions?: ToastTone | ToastOptions) => void;
  signOut: () => Promise<void>;
}

export const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function useWorkspace() {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) throw new Error('Workspace content requires an authenticated layout.');
  return workspace;
}
