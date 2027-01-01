export interface BotIdProtectedRoute {
  readonly path: string;
  readonly method: 'POST' | 'PUT';
  readonly advancedOptions: { readonly checkLevel: 'basic' };
}

/**
 * Single source of truth for Vercel BotID Basic (free tier) route protection.
 * Every entry matches an interactive browser-called Next.js API route.
 * Privacy opt-out / cancellation routes (proactive/dismiss, proposals cancel,
 * memory delete/pause) and ops/worker routes are intentionally excluded.
 */
export const BOTID_PROTECTED_ROUTES: readonly BotIdProtectedRoute[] = [
  { path: '/api/assistant/ask', method: 'POST', advancedOptions: { checkLevel: 'basic' } },
  { path: '/api/assistant/v83-runs', method: 'POST', advancedOptions: { checkLevel: 'basic' } },
  { path: '/api/assistant/proactive/accept', method: 'POST', advancedOptions: { checkLevel: 'basic' } },
  { path: '/api/assistant/proposals/*/confirm', method: 'POST', advancedOptions: { checkLevel: 'basic' } },
  { path: '/api/assistant/preferences', method: 'POST', advancedOptions: { checkLevel: 'basic' } },
  { path: '/api/assistant/preferences', method: 'PUT', advancedOptions: { checkLevel: 'basic' } },
  { path: '/api/documents/index-wake', method: 'POST', advancedOptions: { checkLevel: 'basic' } },
  { path: '/api/workspace-assistant/extract', method: 'POST', advancedOptions: { checkLevel: 'basic' } },
  { path: '/api/workspace-assistant/chat', method: 'POST', advancedOptions: { checkLevel: 'basic' } },
  { path: '/api/workspace-assistant/execute', method: 'POST', advancedOptions: { checkLevel: 'basic' } },
];

export interface BotIdRuntimeEnv {
  readonly VERCEL?: string;
  readonly BOTID_DISABLED?: string;
  readonly NODE_ENV?: string;
}

/**
 * BotID requires Vercel's managed request context + OIDC token.
 * Automatically active on Vercel Production/Preview builds unless explicitly
 * disabled with BOTID_DISABLED=1; cleanly inactive in local dev and non-Vercel CI.
 */
export function isBotIdEnabledForRuntime(env: BotIdRuntimeEnv): boolean {
  if (env.BOTID_DISABLED === '1') return false;
  return env.VERCEL === '1' && env.NODE_ENV === 'production';
}
