'use client';

import { useCallback, useState } from 'react';
import { useRouter } from 'next/navigation';
import LandingPage from './Index';

export interface LandingSignedInUser {
  readonly id: string;
  readonly name: string;
  readonly email: string;
}

export function HomeClient({
  initialUser,
}: {
  readonly initialUser: LandingSignedInUser | null;
}) {
  const router = useRouter();
  const initialUserId = initialUser?.id ?? null;
  const [prevInitialUserId, setPrevInitialUserId] = useState<string | null>(initialUserId);
  const [signedOutUserId, setSignedOutUserId] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState('');

  if (prevInitialUserId !== initialUserId) {
    setPrevInitialUserId(initialUserId);
    setSignedOutUserId(null);
    setSignOutError('');
  }

  const activeUser =
    initialUser && initialUser.id && initialUser.id !== signedOutUserId ? initialUser : null;

  const handleNavigateApp = useCallback(() => {
    router.push('/dashboard');
  }, [router]);

  const handleNavigateSettings = useCallback(() => {
    router.push('/settings');
  }, [router]);

  const handleStartOnboarding = useCallback(() => {
    router.replace('/onboarding');
  }, [router]);

  const handleSignOut = useCallback(async (): Promise<boolean> => {
    if (!activeUser || signingOut) return false;
    setSigningOut(true);
    setSignOutError('');
    try {
      const [{ browserSupabase }, { workspaceCache }] = await Promise.all([
        import('@/lib/supabase/client'),
        import('@/lib/workspace/cache'),
      ]);
      const { error } = await browserSupabase().auth.signOut({ scope: 'local' });
      if (error) throw error;
      workspaceCache.clearAccount(activeUser.id);
      workspaceCache.clearAll();
      try {
        const reminderPrefix = `getstudy:reminders:${activeUser.id}:`;
        const keysToRemove: string[] = [];
        for (let i = 0; i < window.localStorage.length; i += 1) {
          const key = window.localStorage.key(i);
          if (key && key.startsWith(reminderPrefix)) keysToRemove.push(key);
        }
        for (const key of keysToRemove) window.localStorage.removeItem(key);
      } catch {
        // localStorage may be unavailable in strict privacy contexts
      }
      setSignedOutUserId(activeUser.id);
      router.refresh();
      return true;
    } catch {
      setSignOutError('Could not sign out. Try again.');
      return false;
    } finally {
      setSigningOut(false);
    }
  }, [activeUser, router, signingOut]);

  return (
    <LandingPage
      user={activeUser}
      signingOut={signingOut}
      signOutError={signOutError}
      onNavigateApp={handleNavigateApp}
      onNavigateSettings={handleNavigateSettings}
      onStartOnboarding={handleStartOnboarding}
      onSignOut={handleSignOut}
    />
  );
}
