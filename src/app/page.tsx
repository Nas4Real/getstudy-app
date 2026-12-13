'use client';

import { useRouter } from 'next/navigation';
import LandingPage from '@/components/landing/Index';

export default function Home() {
  const router = useRouter();
  return <LandingPage onNavigateApp={() => router.replace('/dashboard')}
    onStartOnboarding={() => router.replace('/onboarding')} />;
}
