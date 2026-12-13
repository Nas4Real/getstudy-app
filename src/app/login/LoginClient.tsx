'use client';

import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';

const AuthModal = dynamic(() => import('@/components/landing/alula/AlulaAuthModal'), { ssr: false });

export function LoginClient({ initialMode }: { initialMode: 'signin' | 'signup' }) {
  const router = useRouter();
  return (
    <main className="min-h-dvh bg-black">
      <AuthModal
        isOpen
        initialMode={initialMode}
        onClose={() => router.replace('/')}
        onSuccess={mode => router.replace(mode === 'signup' ? '/onboarding' : '/dashboard')}
      />
    </main>
  );
}
