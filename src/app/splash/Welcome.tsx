'use client';

import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';

const Splash = dynamic(() => import('@/components/splash/SplashView').then(m => m.SplashView), {ssr:false});

export function Welcome({destination}:{destination:'calendar'|'flashcards'|'dashboard'}) {
  const router = useRouter();
  return <Splash autoContinue onEnterApp={() => router.replace('/' + destination)}
    onNavigateLanding={() => router.replace('/')} />;
}
