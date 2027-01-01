'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Bell,
  Bot,
  CalendarDays,
  CheckSquare,
  FolderOpen,
  LayoutDashboard,
  Menu,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSelectedLayoutSegment } from 'next/navigation';
import { countDueFlashcards } from '@/lib/workspace/flashcards';
import { workspaceToday } from '@/lib/workspace/dates';
import { Sidebar } from '@/components/layout/Sidebar';
import { ProfileDropdown } from '@/components/layout/ProfileDropdown';
import { Dialog } from '@/components/common/Dialog';
import { ToastHost } from '@/components/common/ToastHost';
import { dismissToast, showToast, type ToastOptions, type ToastTone } from '@/components/common/toastStore';
import { useNotifications } from '@/components/notifications/useNotifications';
import { NotificationDropdown } from '@/components/notifications/NotificationDropdown';
import { browserSupabase } from '@/lib/supabase/client';
import { workspaceCache } from '@/lib/workspace/cache';
import { check, type SubjectRow } from '@/lib/workspace/data';
import { readWorkspaceSubjects } from '@/lib/workspace/curriculum';
import type { WorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';
import { ChatProvider } from '../ai/ChatProvider';
import { WorkspaceContext } from './WorkspaceContext';
import { useResource } from './useResource';
import { isWorkspacePage } from '@/lib/workspace/navigation';
import type { PageType } from '@/types';

export function WorkspaceApp({
  user,
  initialSubjects,
  initialZone,
  initialPendingTasks,
  children,
}: {
  user: WorkspaceUser;
  initialSubjects?: SubjectRow[];
  initialZone?: string;
  initialPendingTasks?: number;
  children: ReactNode;
}) {
  const router = useRouter();
  const segment = useSelectedLayoutSegment();
  const section: PageType = isWorkspacePage(segment) ? segment : 'dashboard';
  const [pendingTasks, setPendingTasks] = useState<number | undefined>(initialPendingTasks);
  const [dueCards, setDueCards] = useState(0);
  const [mobile, setMobile] = useState(false);
  const mobileBellRef = useRef<HTMLButtonElement>(null);
  const [profile, setProfile] = useState(false);
  const [reminderVersion, setReminderVersion] = useState(0);
  const [actionError, setActionError] = useState('');
  const [sessionChanged, setSessionChanged] = useState(false);
  const invalidateCache = useCallback(
    (prefixes: readonly string[]) => {
      workspaceCache.invalidatePrefixes(user.id, prefixes);
    },
    [user.id],
  );
  const refreshReminders = useCallback(() => {
    workspaceCache.invalidatePrefix(user.id, 'notifications:');
    setReminderVersion((value) => value + 1);
  }, [user.id]);

  useEffect(() => {
    const { data: { subscription } } = browserSupabase().auth.onAuthStateChange((_event, session) => {
      if (session?.user.id === user.id) {
        setSessionChanged(false);
        return;
      }
      dismissToast();
      workspaceCache.clearAccount(user.id);
      setSessionChanged(true);
      router.refresh();
    });
    return () => subscription.unsubscribe();
  }, [router, user.id]);

  const [prevSection, setPrevSection] = useState(section);
  if (prevSection !== section) {
    setPrevSection(section);
    setMobile(false);
    setProfile(false);
  }

  useEffect(() => {
    const key = `gs_session_telemetry:${user.id}`;
    try {
      if (window.sessionStorage.getItem(key) === '1') return;
      window.sessionStorage.setItem(key, '1');
    } catch {
      // sessionStorage may be unavailable in strict privacy contexts
    }
    void fetch('/api/auth/session-telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: '{}',
    }).catch(() => {});
  }, [user.id]);

  const loadSubjects = useCallback(() => readWorkspaceSubjects(browserSupabase()), []);
  const loadZone = useCallback(async () => {
    const profile = check(await browserSupabase().from('profiles').select('time_zone').eq('id', user.id).maybeSingle());
    return profile?.time_zone ?? 'UTC';
  }, [user.id]);
  const subjects = useResource(loadSubjects, 0, {
    ownerId: user.id,
    key: 'workspace:subjects',
    staleTimeMs: 60_000,
    initialData: initialSubjects,
  });
  const zone = useResource(loadZone, 0, {
    ownerId: user.id,
    key: 'workspace:zone',
    staleTimeMs: 60_000,
    initialData: initialZone,
  });
  const refreshSubjects = useCallback(() => {
    workspaceCache.invalidatePrefixes(user.id, [
      'workspace:subjects',
      'curriculum:',
      'dashboard:',
      'calendar:',
      'tasks:',
      'flashcards:',
    ]);
    subjects.refresh();
  }, [user.id, subjects.refresh]);
  const refreshZone = useCallback(() => {
    workspaceCache.invalidatePrefixes(user.id, [
      'workspace:zone',
      'dashboard:',
      'calendar:',
      'tasks:',
      'flashcards:',
      'notifications:',
    ]);
    zone.refresh();
  }, [user.id, zone.refresh]);
  useEffect(() => {
    if (initialPendingTasks !== undefined) return;
    let active = true;
    void workspaceCache
      .fetch(
        user.id,
        'tasks:pendingCount',
        async () => {
          const { count, error } = await browserSupabase()
            .from('tasks')
            .select('id', { count: 'exact', head: true })
            .eq('completed', false);
          if (error) throw error;
          return count ?? 0;
        },
        { staleTimeMs: 30_000 },
      )
      .then((count) => {
        if (active) setPendingTasks(count);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [user.id, initialPendingTasks]);

  useEffect(() => {
    if (!zone.value) return;
    let active = true;
    const today = workspaceToday(zone.value);
    void workspaceCache
      .fetch(
        user.id,
        'flashcards:dueCount:' + today,
        () => countDueFlashcards(browserSupabase(), today),
        { staleTimeMs: 30_000 },
      )
      .then((count) => {
        if (active) setDueCards(count);
      })
      .catch(() => {
        if (active) setDueCards(0);
      });
    return () => {
      active = false;
    };
  }, [user.id, zone.value]);

  const notifications = useNotifications({ section, ownerId: user.id,
    zone: zone.value ?? 'UTC', subjects: subjects.value ?? [], version: reminderVersion });

  const notify = useCallback((text: string, toneOrOptions?: ToastTone | ToastOptions) => {
    showToast(text, toneOrOptions);
  }, []);

  const navigate = useCallback((page: PageType) => {
    if (!isWorkspacePage(page)) return;
    setMobile(false);
    setProfile(false);
    router.push('/' + page);
  }, [router]);

  const prefetchPage = useCallback((page: PageType) => {
    router.prefetch('/' + page);
  }, [router]);

  const signOut = useCallback(async () => {
    dismissToast();
    try {
      const { error } = await browserSupabase().auth.signOut({ scope: 'local' });
      if (error) throw error;
      workspaceCache.clearAccount(user.id);
      workspaceCache.clearAll();
      try {
        const reminderPrefix = `getstudy:reminders:${user.id}:`;
        const keysToRemove: string[] = [];
        for (let i = 0; i < window.localStorage.length; i += 1) {
          const key = window.localStorage.key(i);
          if (key && key.startsWith(reminderPrefix)) keysToRemove.push(key);
        }
        for (const key of keysToRemove) window.localStorage.removeItem(key);
        for (let i = window.sessionStorage.length - 1; i >= 0; i -= 1) {
          const sk = window.sessionStorage.key(i);
          if (sk && sk.startsWith('getstudy:wa:chats:v1:')) window.sessionStorage.removeItem(sk);
        }
      } catch {
        // localStorage/sessionStorage may be unavailable in strict privacy contexts
      }
      router.replace('/login');
      router.refresh();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : 'Could not sign out.');
    }
  }, [router, user.id]);

  const handleSignOut = useCallback(() => {
    void signOut();
  }, [signOut]);

  const sidebar = useMemo(() => ({
    currentPage: section,
    pendingTasks,
    dueCards,
    name: user.name,
    email: user.email,
    onSignOut: handleSignOut,
  }), [section, pendingTasks, dueCards, user.name, user.email, handleSignOut]);

  const workspaceContextValue = useMemo(() => {
    if (!subjects.value || zone.value === undefined) return null;
    return {
      user,
      subjects: subjects.value,
      zone: zone.value,
      notifications,
      refreshSubjects,
      refreshZone,
      refreshReminders,
      invalidateCache,
      notify,
      signOut,
      setPendingTasks,
      setDueCards,
    };
  }, [
    user,
    subjects.value,
    zone.value,
    notifications,
    refreshSubjects,
    refreshZone,
    refreshReminders,
    invalidateCache,
    notify,
    signOut,
  ]);
  const workspaceError = subjects.error || zone.error;
  const ready = subjects.value !== undefined && zone.value !== undefined;

  if (sessionChanged) return <p role="status" className="p-6 text-sm text-zinc-400">Checking your session…</p>;

  return (
      <div className="h-[100dvh] w-screen bg-black text-zinc-200 font-jakarta flex flex-col lg:flex-row p-0 sm:p-2 lg:p-3 gap-0 lg:gap-3 antialiased overflow-hidden selection:bg-white selection:text-black">
        {/* Mobile App Bar Header */}
        <header className="lg:hidden flex items-center justify-between px-4 py-3 bg-[#0c0c0e] border-b border-[#202026] shrink-0 z-30">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobile(true)}
              className="w-10 h-10 min-w-[44px] min-h-[44px] rounded-xl bg-[#18181b] border border-[#27272a] text-zinc-300 hover:text-white flex items-center justify-center transition-colors cursor-pointer"
              aria-label="Open navigation menu"
            >
              <Menu className="w-[18px] h-[18px]" aria-hidden="true" />
            </button>
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-zinc-100 text-black flex items-center justify-center font-bold text-sm">
                G
              </div>
              <span className="font-bold text-base tracking-tight text-white">GetStudy</span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative">
              <button
                ref={mobileBellRef}
                type="button"
                aria-expanded={notifications.openAnchor === 'mobile'}
                onClick={() => {
                  setProfile(false);
                  notifications.toggleAnchor('mobile');
                }}
                className="w-10 h-10 min-w-[44px] min-h-[44px] rounded-xl border transition-colors flex items-center justify-center relative cursor-pointer bg-[#18181b] border-[#27272a] text-zinc-300 hover:text-white"
                aria-label="Notifications"
                title={notifications.unreadCount > 0 ? `${notifications.unreadCount} unread notifications` : 'Notifications'}
              >
                <Bell className="w-4 h-4" aria-hidden="true" />
                {notifications.unreadCount > 0 && <span className="absolute top-2.5 right-2.5 size-2 rounded-full bg-red-500" />}
              </button>
              {notifications.openAnchor === 'mobile' && (
                <NotificationDropdown
                  feed={notifications}
                  trigger={mobileBellRef}
                  onClose={() => notifications.close()}
                  onNavigateToNotifications={() => {
                    notifications.close();
                    navigate('notifications');
                  }}
                />
              )}
            </div>

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();

                setProfile((prev) => !prev);
              }}
              className="w-10 h-10 min-w-[44px] min-h-[44px] rounded-full overflow-hidden border border-[#27272a] cursor-pointer"
              aria-label="User profile and account options"
            >
              <span className="font-semibold">{user.name.slice(0, 1).toUpperCase()}</span>
            </button>
          </div>
        </header>

        {/* Mobile Drawer (Slide-over with Backdrop) */}
        {mobile && (
          <Dialog label="Navigation" onClose={() => setMobile(false)}>
          <div className="fixed inset-0 z-50 flex lg:hidden animate-fade-in">
            <div
              className="fixed inset-0 bg-black/80 backdrop-blur-sm transition-opacity"
              onClick={() => setMobile(false)}
            />
            <div className="relative z-10 h-full animate-in slide-in-from-left duration-200">
              <Sidebar
                {...sidebar}
                onPrefetchPage={prefetchPage}
                onCloseMobile={() => setMobile(false)}
                isMobile={true}
              />
            </div>
          </div>
          </Dialog>
        )}

        {/* Desktop Persistent Sidebar */}
        <Sidebar
          {...sidebar}
          onPrefetchPage={prefetchPage}
        />

        <main className="flex-1 min-w-0 min-h-0 bg-black rounded-none lg:rounded-2xl border-0 lg:border lg:border-white/[0.08] font-jakarta shadow-2xl flex flex-col h-full overflow-hidden relative">
          <div className="flex min-h-0 flex-1 flex-col">
            {(actionError || workspaceError) && <div role="alert" className="border-b border-rose-950 px-4 py-3 text-sm text-rose-300">
              {actionError || workspaceError} <button className="underline" type="button" onClick={() => {
                setActionError('');
                if (subjects.error) subjects.refresh();
                if (zone.error) zone.refresh();
              }}>Retry</button>
            </div>}
            {!ready && (subjects.pending || zone.pending) && <p role="status" className="p-6 text-sm text-zinc-400">Loading workspace…</p>}
            {workspaceContextValue && <WorkspaceContext.Provider value={workspaceContextValue}>
              <ChatProvider>{children}</ChatProvider>
            </WorkspaceContext.Provider>}
          </div>
          {/* Mobile Bottom Navigation Bar (5 Primary Tabs; Subjects & Flashcards live in the Drawer) */}
          <nav aria-label="Main navigation" className="app-bottom-nav lg:hidden flex items-center justify-around bg-black/90 backdrop-blur-xl border-t border-white/[0.08] py-1.5 px-1 sm:px-2 shrink-0 z-30">
            {[
              { id: 'dashboard', label: 'Overview', Icon: LayoutDashboard },
              { id: 'calendar', label: 'Calendar', Icon: CalendarDays },
              { id: 'tasks', label: 'Tasks', Icon: CheckSquare },
              { id: 'documents', label: 'Docs', Icon: FolderOpen },
              { id: 'ai-assistant', label: 'AI', Icon: Bot },
            ].map((item) => {
              const isActive = section === item.id;
              return (
                <Link
                  key={item.id}
                  href={`/${item.id}`}
                  prefetch={false}
                  onClick={() => {
                    setMobile(false);
                    setProfile(false);
                  }}
                  onMouseEnter={() => prefetchPage(item.id as PageType)}
                  onFocus={() => prefetchPage(item.id as PageType)}
                  aria-label={item.label}
                  aria-current={isActive ? 'page' : undefined}
                  className={`flex flex-col items-center justify-center flex-1 py-1 min-h-[44px] rounded-xl transition-colors cursor-pointer ${
                    isActive ? 'text-white' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <div
                    className={`p-1 rounded-lg transition-colors ${
                      isActive ? 'bg-white/10 text-white' : 'text-zinc-400'
                    }`}
                  >
                    <item.Icon className="w-[18px] h-[18px]" aria-hidden="true" />
                  </div>
                  <span
                    className={`max-w-full truncate text-[11.5px] sm:text-xs tracking-tight transition-colors ${
                      isActive ? 'font-bold text-white' : 'font-medium text-zinc-400'
                    }`}
                  >
                    {item.label}
                  </span>
                </Link>
              );
            })}
          </nav>
        </main>
        <ProfileDropdown isOpen={profile} anchor="header" name={user.name} email={user.email}
          onClose={() => setProfile(false)} onNavigateSettings={() => navigate('settings')} onSignOut={() => void signOut()} />
        <ToastHost layer="root" />
      </div>
  );
}
