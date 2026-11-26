import { serverSupabase } from '@/lib/supabase/server';

export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  if (code) {
    const { error } = await (await serverSupabase()).auth.exchangeCodeForSession(code);
    if (!error) return new Response(null, { status: 303, headers: { Location: '/reset-password', 'Cache-Control': 'no-store' } });
  }
  return new Response(null, { status: 303, headers: { Location: '/login?auth=expired', 'Cache-Control': 'no-store' } });
}
