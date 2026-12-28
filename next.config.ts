import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import { withSentryConfig } from '@sentry/nextjs/config';
import { withWorkflow } from 'workflow/next';
import { API_CONTENT_SECURITY_POLICY } from './src/lib/security/csp';
import { isBotIdEnabledForRuntime } from './src/lib/security/botid-routes';

const config: NextConfig = {
  turbopack: { root: fileURLToPath(new URL('.', import.meta.url)) },
  env: {
    NEXT_PUBLIC_BOTID_ENABLED: isBotIdEnabledForRuntime(process.env) ? '1' : '',
  },
  ...(process.env.NODE_ENV === 'development'
    ? { allowedDevOrigins: ['192.168.1.194', '127.0.0.1', 'localhost'] }
    : {}),
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          ...(process.env.NODE_ENV === 'production'
            ? [{ key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' }]
            : []),
        ],
      },
      {
        source: '/api/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: API_CONTENT_SECURITY_POLICY },
        ],
      },
    ];
  },
};

const sentryWrappedConfig = withSentryConfig(config, {
  org: 'nas4real',
  project: 'getstudy',
  silent: true,
  telemetry: false,
  // Security v2 (#14, #15): never inject /admin App Router paths into public client bundles
  // and never auto-generate an unauthenticated /sentry-tunnel relay on Vercel builds.
  routeManifestInjection: false,
  tunnelRoute: false,
  bundleSizeOptimizations: {
    excludeDebugStatements: true,
    excludeTracing: true,
    excludeReplayIframe: true,
    excludeReplayShadowDom: true,
    excludeReplayWorker: true,
  },
  sourcemaps: { disable: !process.env.SENTRY_AUTH_TOKEN },
  // Next.js reports App Router errors with the route template through onRequestError.
  webpack: { autoInstrumentAppDirectory: false },
});

export default withWorkflow(sentryWrappedConfig, {
  workflows: {
    // Keep generated workflow/step bundles lean and free of inline source maps (Hobby 250 MB cap).
    sourcemap: false,
  },
});
