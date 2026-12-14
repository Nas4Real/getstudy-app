'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useRouter, useSelectedLayoutSegment } from 'next/navigation';
import { countDueFlashcards } from '@/lib/workspace/flashcards';
import { workspaceToday } from '@/lib/workspace/dates';
import { Sidebar } from '@/components/layout/Sidebar';
import { ProfileDropdown } from '@/components/layout/ProfileDropdown';
import { IconRegistry } from '@/components/common/IconRegistry';
import { Dialog } from '@/components/common/Dialog';
import { Toast } from '@/components/common/Toast';
import { ToastContext } from '@/components/common/ToastContext';
import { useNotifications } from '@/components/notifications/useNotifications';
import { browserSupabase } from '@/lib/supabase/client';
import { workspaceCache } from '@/lib/workspace/cache';
import { check, type SubjectRow } from '@/lib/workspace/data';
import { readWorkspaceSubjects } from '@/lib/workspace/curriculum';
import type { WorkspaceUser } from '@/lib/workspace/requireWorkspaceUser';
import { ChatProvider } from '../ai/ChatProvider';
import { WorkspaceContext } from './WorkspaceContext';
import { useResource } from './useResource';
import type { PageType } from '@/types';

const workspacePages: readonly PageType[] = ['dashboard', 'calendar', 'tasks', 'subjects', 'documents', 'flashcards', 'ai-assistant', 'notifications', 'settings'];

export function WorkspaceApp({
  user,
  initialSubjects,
  initialZone,
  children,
}: {
  user: WorkspaceUser;
  initialSubjects?: SubjectRow[];
  initialZone?: string;
  children: ReactNode;
}) {
  const router = useRouter();
  const segment = useSelectedLayoutSegment();
  const section = workspacePages.find((page) => page === segment) ?? 'dashboard';
  const [pendingTasks, setPendingTasks] = useState<number>();
  const [dueCards, setDueCards] = useState(0);
  const [mobile, setMobile] = useState(false);
  const [profile, setProfile] = useState(false);
  const [reminderVersion, setReminderVersion] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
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
      workspaceCache.clearAccount(user.id);
      setSessionChanged(true);
      router.refresh();
    });
    return () => subscription.unsubscribe();
  }, [router, user.id]);

  useEffect(() => {
    setMobile(false);
    setProfile(false);
  }, [section]);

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

  const notify = useCallback((text: string) => {
    setMessage(text);
    window.setTimeout(() => setMessage((current) => current === text ? null : current), 3200);
  }, []);

  function navigate(page: PageType) {
    if (!workspacePages.includes(page)) return;
    setMobile(false);
    setProfile(false);
    router.push('/' + page);
  }

  async function signOut() {
    try {
      const { error } = await browserSupabase().auth.signOut({ scope: 'local' });
      if (error) throw error;
      workspaceCache.clearAccount(user.id);
      workspaceCache.clearAll();
      router.replace('/login');
      router.refresh();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : 'Could not sign out.');
    }
  }

  const sidebar = {
    currentPage: section, pendingTasks, dueCards, name: user.name, email: user.email, onSignOut: () => void signOut(),
  };
  const workspaceError = subjects.error || zone.error;
  const ready = subjects.value !== undefined && zone.value !== undefined;

  if (sessionChanged) return <p role="status" className="p-6 text-sm text-zinc-400">Checking your session…</p>;

  return (
    <ToastContext.Provider value={message}>
      <IconRegistry />
      <link rel="stylesheet" precedence="workspace" href="https://fonts.googleapis.com/css2?family=Geist:wght@300;400;500;600;700;800&family=Geist+Mono:wght@400;500;600;700&family=Inter:wght@300;400;500;600;700;800&family=Plus+Jakarta+Sans:ital,wght@0,300;0,400;0,500;0,600;0,700;0,800;1,400;1,600&family=JetBrains+Mono:wght@400;500;600;700&family=Poppins:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&display=swap" />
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
              <iconify-icon icon="lucide:menu" width="18" />
            </button>
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-zinc-100 text-black flex items-center justify-center font-bold text-sm">
                G
              </div>
              <span className="font-bold text-base tracking-tight text-white">GetStudy</span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => navigate('notifications')}
              className="w-10 h-10 min-w-[44px] min-h-[44px] rounded-xl border transition-colors flex items-center justify-center relative cursor-pointer bg-[#18181b] border-[#27272a] text-zinc-300 hover:text-white"
              aria-label="View notifications"
              title={`${notifications.unreadCount} unread notifications`}
            >
              <iconify-icon icon="lucide:bell" width="16" />
              {notifications.unreadCount > 0 && <span className="absolute top-2.5 right-2.5 size-2 rounded-full bg-red-500" />}
            </button>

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
                onSelectPage={navigate}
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
          onSelectPage={navigate}
          onPrefetchPage={(page) => router.prefetch("/" + page)}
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
            {subjects.value && zone.value !== undefined && <WorkspaceContext.Provider value={{
              user, subjects: subjects.value, zone: zone.value, notifications,
              refreshSubjects, refreshZone, refreshReminders, invalidateCache, notify, signOut,
              setPendingTasks, setDueCards,
            }}>
              <ChatProvider>{children}</ChatProvider>
            </WorkspaceContext.Provider>}
          </div>
          {/* Mobile Bottom Navigation Bar (1-Tap Tab Switching) */}
          <nav aria-label="Main navigation" className="app-bottom-nav lg:hidden flex items-center justify-around bg-black/90 backdrop-blur-xl border-t border-white/[0.08] py-1.5 px-0 sm:px-2 shrink-0 z-30">
            {[
              { id: 'dashboard', label: 'Overview', icon: 'lucide:layout-dashboard' },
              { id: 'calendar', label: 'Calendar', icon: 'lucide:calendar-days' },
              { id: 'tasks', label: 'Tasks', icon: 'lucide:check-square' },
              { id: 'flashcards', label: 'Cards', icon: 'lucide:layers' },
              { id: 'ai-assistant', label: 'AI', icon: 'lucide:bot' },
              { id: 'subjects', label: 'Subjects', icon: 'lucide:book-open' },
              { id: 'documents', label: 'Docs', icon: 'lucide:folder-open' },
            ].map((item) => {
              const isActive = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigate(item.id as PageType)}
                  aria-label={item.label}
                  aria-current={isActive ? 'page' : undefined}
                  className={`flex flex-col items-center justify-center flex-1 py-1 min-h-[44px] rounded-xl transition-all cursor-pointer ${
                    isActive ? 'text-white' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  <div
                    className={`p-1 rounded-lg transition-all ${
                      isActive ? 'bg-white/10 text-white' : 'text-zinc-400'
                    }`}
                  >
                    <iconify-icon icon={item.icon} width="18" />
                  </div>
                  <span
                    className={`max-w-full truncate text-[10px] sm:text-xs tracking-tight transition-colors ${
                      isActive ? 'font-bold text-white' : 'font-medium text-zinc-400'
                    }`}
                  >
                    {item.label}
                  </span>
                </button>
              );
            })}
          </nav>
        </main>
        <ProfileDropdown isOpen={profile} anchor="header" name={user.name} email={user.email}
          onClose={() => setProfile(false)} onNavigateSettings={() => navigate('settings')} onSignOut={() => void signOut()} />
        <Toast message={message} />
      </div>
    </ToastContext.Provider>
  );
}
