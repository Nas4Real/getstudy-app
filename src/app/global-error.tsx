'use client';

import { useEffect } from 'react';

export default function GlobalError({ error, reset }: { error: Error; reset: () => void }) {
  useEffect(() => {
    void import('@sentry/nextjs')
      .then(({ captureException }) => {
        captureException(error);
      })
      .catch(() => {});
  }, [error]);

  return (
    <html lang="en" className="dark">
      <body>
        <main className="mx-auto max-w-md p-8">
          <h1 className="text-xl font-semibold">Something went wrong</h1>
          <p className="mt-2">Try loading the page again.</p>
          <button type="button" onClick={reset} className="mt-4 rounded-lg border px-4 py-2">
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
