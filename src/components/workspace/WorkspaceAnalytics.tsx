'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useRef } from 'react';

const token = process.env.NEXT_PUBLIC_POSTHOG_KEY;
const host = process.env.NEXT_PUBLIC_POSTHOG_HOST;
const endpoint = getCaptureEndpoint();
const workspaceScreens = new Set(['/dashboard', '/tasks', '/calendar', '/subjects', '/documents', '/notifications', '/settings']);

function getCaptureEndpoint() {
  if (!host) return null;
  try {
    const url = new URL('/i/v1/analytics/events', host);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export function WorkspaceAnalytics() {
  const pathname = usePathname();
  const lastScreen = useRef<string | null>(null);
  const visitId = useRef<string | null>(null);

  useEffect(() => {
    if (!token || !endpoint || !pathname || !workspaceScreens.has(pathname)) return;
    if (lastScreen.current === pathname || !globalThis.crypto?.randomUUID) return;

    lastScreen.current = pathname;
    visitId.current ??= crypto.randomUUID();
    const timestamp = new Date().toISOString();

    void fetch(endpoint, {
      method: 'POST',
      credentials: 'omit',
      keepalive: true,
      referrerPolicy: 'no-referrer',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'PostHog-Sdk-Info': 'getstudy-web/1.0.0',
        'PostHog-Request-Id': crypto.randomUUID(),
        'PostHog-Attempt': '1',
        'PostHog-Request-Timestamp': timestamp,
      },
      body: JSON.stringify({
        created_at: timestamp,
        batch: [{
          event: '$pageview',
          uuid: crypto.randomUUID(),
          distinct_id: visitId.current,
          timestamp,
          options: { process_person_profile: false },
          properties: {
            $current_url: `${window.location.origin}${pathname}`,
            $pathname: pathname,
            $geoip_disable: true,
            environment: process.env.NEXT_PUBLIC_VERCEL_ENV ?? process.env.NODE_ENV,
          },
        }],
      }),
    }).catch(() => {
      // Analytics is best-effort and must never interrupt workspace navigation.
    });
  }, [pathname]);

  return null;
}
