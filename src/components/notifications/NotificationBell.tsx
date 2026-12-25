'use client';

import { useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Bell } from 'lucide-react';
import { useWorkspace } from '../workspace/WorkspaceContext';
import { FOCUS_RING } from '../common/uiTokens';
import { NotificationDropdown } from './NotificationDropdown';

/**
 * Shared header Notifications bell + dropdown trigger rendered consistently
 * across all workspace pages (Overview, Calendar, Tasks, Subjects, Documents,
 * Flashcards, AI Assistant, and Settings).
 */
export function NotificationBell({ className = 'hidden lg:block' }: { className?: string }) {
  const router = useRouter();
  const { notifications } = useWorkspace();
  const bellRef = useRef<HTMLButtonElement>(null);
  const { unreadCount, openAnchor } = notifications;
  const isOpen = openAnchor === 'desktop';

  return (
    <div className={`relative shrink-0 ${className}`}>
      <button
        type="button"
        ref={bellRef}
        aria-expanded={isOpen}
        onClick={() => notifications.toggleAnchor('desktop')}
        className={`w-10 h-10 rounded-full border transition-all flex items-center justify-center relative group cursor-pointer ${FOCUS_RING} ${
          isOpen
            ? 'border-white/45 bg-white/[0.12] text-white'
            : 'border-white/[0.12] bg-white/[0.03] hover:bg-white/[0.08] text-zinc-200 hover:text-white hover:border-white/25'
        }`}
        aria-label="Notifications"
        title={unreadCount > 0 ? `${unreadCount} unread notifications` : 'Notifications'}
      >
        <Bell
          className="w-4 h-4 transition-transform group-hover:rotate-12 duration-200"
          aria-hidden="true"
        />
        {unreadCount > 0 && (
          <span className="absolute top-2.5 right-2.5 w-2 h-2 rounded-full bg-red-500 border border-[#050507]" />
        )}
      </button>

      {isOpen && (
        <NotificationDropdown
          feed={notifications}
          trigger={bellRef}
          onClose={() => notifications.close()}
          onNavigateToNotifications={() => {
            notifications.close();
            router.push('/notifications');
          }}
        />
      )}
    </div>
  );
}
