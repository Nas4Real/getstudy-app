'use client';

import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';

const Onboarding = dynamic(() => import('@/components/onboarding/OnboardingView'), {ssr:false});

export function Setup({ownerId,name}:{ownerId:string;name:string}) {
  const router = useRouter();
  return <Onboarding ownerId={ownerId} initialUserName={name}
    onSkipToDashboard={() => router.replace('/dashboard')}
    onComplete={view => router.replace('/splash?view=' + view)} />;
}
