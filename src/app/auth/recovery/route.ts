import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';

export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  if (code) {
    const supabase = await serverSupabase();
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) {
      const session = await requireVerifiedSession(supabase);
      if (!session.ok && session.reason === 'mfa_aal2_required') {
        return new Response(null, {
          status: 303,
          headers: { Location: '/auth/mfa?next=%2Freset-password', 'Cache-Control': 'no-store' },
        });
      }
      if (session.ok) {
        return new Response(null, { status: 303, headers: { Location: '/reset-password', 'Cache-Control': 'no-store' } });
      }
    }
  }
  return new Response(null, { status: 303, headers: { Location: '/login?auth=expired', 'Cache-Control': 'no-store' } });
}
