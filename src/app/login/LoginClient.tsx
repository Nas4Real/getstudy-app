'use client';

import { useCallback } from 'react';
import { useRouter } from 'next/navigation';
import AlulaAuthModal from '@/components/landing/alula/AlulaAuthModal';

export function LoginClient({
  initialMode,
  initialAuthParam,
}: {
  initialMode: 'signin' | 'signup';
  initialAuthParam?: 'expired' | 'cancelled';
}) {
  const router = useRouter();
  const handleClose = useCallback(() => {
    router.replace('/');
  }, [router]);
  const handleSuccess = useCallback(
    (mode: 'signin' | 'signup') => {
      router.replace(mode === 'signup' ? '/onboarding' : '/dashboard');
    },
    [router],
  );
  return (
    <main className="min-h-dvh bg-black">
      <AlulaAuthModal
        isOpen
        inline
        initialMode={initialMode}
        initialAuthParam={initialAuthParam}
        onClose={handleClose}
        onSuccess={handleSuccess}
      />
    </main>
  );
}
