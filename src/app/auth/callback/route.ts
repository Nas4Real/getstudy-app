import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';

const ALLOWED_NEXT_PATHS = new Set(['/dashboard', '/onboarding']);

export async function GET(request: Request) {
  const url = new URL(request.url);
  if (url.searchParams.get('error')) {
    return new Response(null, { status: 303, headers: { Location: '/login?auth=cancelled', 'Cache-Control': 'no-store' } });
  }
  const code = url.searchParams.get('code');
  const rawNext = url.searchParams.get('next');
  const destination = rawNext && ALLOWED_NEXT_PATHS.has(rawNext) ? rawNext : '/onboarding';
  if (code) {
    const supabase = await serverSupabase();
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) {
      const session = await requireVerifiedSession(supabase);
      if (!session.ok && session.reason === 'mfa_aal2_required') {
        return new Response(null, {
          status: 303,
          headers: {
            Location: `/auth/mfa?next=${encodeURIComponent(destination)}`,
            'Cache-Control': 'no-store',
          },
        });
      }
      if (session.ok) {
        return new Response(null, { status: 303, headers: { Location: destination, 'Cache-Control': 'no-store' } });
      }
    }
  }
  return new Response(null, { status: 303, headers: { Location: '/login?auth=expired', 'Cache-Control': 'no-store' } });
}
