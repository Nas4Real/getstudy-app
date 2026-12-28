import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import { HomeClient, type LandingSignedInUser } from '@/components/landing/HomeClient';

export const dynamic = 'force-dynamic';

async function resolveSignedInLandingUser(): Promise<LandingSignedInUser | null> {
  try {
    const client = await serverSupabase();
    const session = await requireVerifiedSession(client);
    if (!session.ok) return null;
    const { user } = session;
    const fullName =
      typeof user.user_metadata?.full_name === 'string' && user.user_metadata.full_name.trim()
        ? user.user_metadata.full_name.trim()
        : user.email?.split('@')[0] || 'Student';
    return {
      id: user.id ?? '',
      name: fullName,
      email: user.email ?? '',
    };
  } catch {
    return null;
  }
}

export default async function Home() {
  const initialUser = await resolveSignedInLandingUser();
  return <HomeClient initialUser={initialUser} />;
}
