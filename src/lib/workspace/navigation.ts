import type { PageType } from '../../types/index.ts';

/** Canonical list of authenticated student workspace route segments. */
export const WORKSPACE_PAGES = [
  'dashboard',
  'calendar',
  'tasks',
  'subjects',
  'documents',
  'flashcards',
  'ai-assistant',
  'notifications',
  'settings',
] as const satisfies readonly PageType[];

export type WorkspacePage = (typeof WORKSPACE_PAGES)[number];

export function isWorkspacePage(page: string | null | undefined): page is WorkspacePage {
  return typeof page === 'string' && (WORKSPACE_PAGES as readonly string[]).includes(page);
}

export const WORKSPACE_ROUTE_PREFIXES = WORKSPACE_PAGES.map(
  (page) => `/${page}` as const,
);

/** Non-workspace authenticated or security-sensitive route prefixes. */
export const AUTH_AND_ADMIN_PREFIXES = [
  '/login',
  '/auth/mfa',
  '/reset-password',
  '/onboarding',
  '/splash',
  '/admin',
] as const;

/** All private route prefixes requiring strict CSP and no-store cache headers. */
export const PRIVATE_AUTH_PREFIXES = [
  ...AUTH_AND_ADMIN_PREFIXES,
  ...WORKSPACE_ROUTE_PREFIXES,
] as const;
