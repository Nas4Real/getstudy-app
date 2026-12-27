import { redirect } from 'next/navigation';
import { serverSupabase } from '@/lib/supabase/server';
import {
  isSafePostAuthNextPath,
  requireVerifiedSession,
} from '@/lib/auth/session-assurance';
import { MfaChallengeView } from '@/components/auth/MfaChallengeView';

export const dynamic = 'force-dynamic';

interface MfaPageProps {
  readonly searchParams: Promise<{ readonly next?: string | string[] }>;
}

export default async function MfaChallengePage({ searchParams }: MfaPageProps) {
  const params = await searchParams;
  const rawNext = Array.isArray(params.next) ? params.next[0] : params.next;
  const safeNext = isSafePostAuthNextPath(rawNext, '/dashboard');

  const client = await serverSupabase();
  const session = await requireVerifiedSession(client);

  if (session.ok) {
    redirect(safeNext);
  }
  if (session.reason !== 'mfa_aal2_required') {
    redirect('/login');
  }

  const { data } = await client.auth.getUser();
  return <MfaChallengeView nextPath={safeNext} email={data.user?.email ?? ''} />;
}
