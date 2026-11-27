import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import { withSentryConfig } from '@sentry/nextjs/config';

const connectSources = ["'self'"];
const posthogHost = process.env.NEXT_PUBLIC_POSTHOG_KEY ? process.env.NEXT_PUBLIC_POSTHOG_HOST : undefined;
for (const source of [process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.NEXT_PUBLIC_SENTRY_DSN, posthogHost]) {
  if (!source || !URL.canParse(source)) continue;
  const url = new URL(source);
  if (url.protocol === 'https:' || url.protocol === 'http:') connectSources.push(url.origin);
}

const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://i.pravatar.cc https://api.dicebear.com",
  `connect-src ${connectSources.join(' ')}`,
].join('; ');

const config: NextConfig = {
  turbopack: { root: fileURLToPath(new URL('.', import.meta.url)) },
  async headers() {
    return [{
      source: '/:path*',
      headers: [
        { key: 'Content-Security-Policy-Report-Only', value: contentSecurityPolicy },
        { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'X-Frame-Options', value: 'DENY' },
      ],
    }];
  },
};

export default withSentryConfig(config, {
  org: 'nas4real',
  project: 'getstudy',
  silent: true,
  telemetry: false,
  bundleSizeOptimizations: { excludeTracing: true },
  sourcemaps: { disable: !process.env.SENTRY_AUTH_TOKEN },
  // Next.js reports App Router errors with the route template through onRequestError.
  webpack: { autoInstrumentAppDirectory: false },
});
