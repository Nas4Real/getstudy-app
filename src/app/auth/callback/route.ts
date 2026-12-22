import { serverSupabase } from '@/lib/supabase/server';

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
    const { error } = await (await serverSupabase()).auth.exchangeCodeForSession(code);
    if (!error) return new Response(null, { status: 303, headers: { Location: destination, 'Cache-Control': 'no-store' } });
  }
  return new Response(null, { status: 303, headers: { Location: '/login?auth=expired', 'Cache-Control': 'no-store' } });
}
