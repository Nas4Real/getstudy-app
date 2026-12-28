'use client';

import { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { TURNSTILE_SCRIPT_SRC, type TurnstileAction } from '@/lib/security/turnstile';

type TurnstileWidgetId = string;

interface TurnstileRenderOptions {
  readonly sitekey: string;
  readonly action: TurnstileAction;
  readonly theme: 'dark';
  readonly size: 'flexible' | 'normal' | 'compact';
  readonly callback: (token: string) => void;
  readonly 'expired-callback': () => void;
  readonly 'timeout-callback': () => void;
  readonly 'error-callback': () => void;
}

interface TurnstileApi {
  readonly render: (container: HTMLElement, options: TurnstileRenderOptions) => TurnstileWidgetId;
  readonly reset: (widgetId: TurnstileWidgetId) => void;
  readonly remove: (widgetId: TurnstileWidgetId) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const TURNSTILE_LOAD_TIMEOUT_MS = 15_000;
let turnstileScriptPromise: Promise<TurnstileApi> | null = null;

function loadTurnstileScript(): Promise<TurnstileApi> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Turnstile is browser-only'));
  }
  if (window.turnstile) {
    return Promise.resolve(window.turnstile);
  }
  if (turnstileScriptPromise) {
    return turnstileScriptPromise;
  }

  turnstileScriptPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${TURNSTILE_SCRIPT_SRC}"]`,
    );
    if (existing && existing.dataset.turnstileState !== 'loading') {
      existing.remove();
    }

    const script =
      existing && existing.dataset.turnstileState === 'loading'
        ? existing
        : document.createElement('script');

    let settled = false;
    let timeoutId: number | null = null;

    const cleanup = () => {
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
        timeoutId = null;
      }
      script.removeEventListener('load', onReady);
      script.removeEventListener('error', onFail);
    };

    const failAndRemove = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      script.remove();
      turnstileScriptPromise = null;
      reject(new Error(message));
    };

    const onReady = () => {
      if (settled) return;
      if (window.turnstile) {
        settled = true;
        cleanup();
        script.dataset.turnstileState = 'loaded';
        resolve(window.turnstile);
      } else {
        failAndRemove('Turnstile API unavailable after script load');
      }
    };

    const onFail = () => {
      failAndRemove('Could not load human verification widget');
    };

    timeoutId = window.setTimeout(() => {
      failAndRemove('Timed out loading human verification widget');
    }, TURNSTILE_LOAD_TIMEOUT_MS);

    script.addEventListener('load', onReady, { once: true });
    script.addEventListener('error', onFail, { once: true });

    if (script !== existing) {
      script.src = TURNSTILE_SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      script.dataset.turnstileState = 'loading';
      document.head.appendChild(script);
    }
  });

  return turnstileScriptPromise;
}

interface TurnstileWidgetProps {
  readonly siteKey: string;
  readonly action: TurnstileAction;
  readonly resetKey: number;
  readonly onToken: (token: string | null) => void;
  readonly className?: string;
}

export function TurnstileWidget({
  siteKey,
  action,
  resetKey,
  onToken,
  className = '',
}: TurnstileWidgetProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<TurnstileWidgetId | null>(null);
  const onTokenRef = useRef(onToken);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    onTokenRef.current = onToken;
  }, [onToken]);

  useEffect(() => {
    let active = true;
    const container = containerRef.current;
    if (!container) return;

    onTokenRef.current(null);

    void loadTurnstileScript()
      .then((api) => {
        if (!active || !container) return;
        setStatusError(null);
        widgetIdRef.current = api.render(container, {
          sitekey: siteKey,
          action,
          theme: 'dark',
          size: 'flexible',
          callback: (token) => {
            if (!active) return;
            setStatusError(null);
            onTokenRef.current(token);
          },
          'expired-callback': () => {
            if (!active) return;
            onTokenRef.current(null);
          },
          'timeout-callback': () => {
            if (!active) return;
            onTokenRef.current(null);
            setStatusError('Verification timed out. Retry below.');
          },
          'error-callback': () => {
            if (!active) return;
            onTokenRef.current(null);
            setStatusError('Verification failed. Disable blockers or retry below.');
          },
        });
      })
      .catch(() => {
        if (!active) return;
        onTokenRef.current(null);
        setStatusError('Could not load human verification. Check your connection and retry.');
      });

    return () => {
      active = false;
      const widgetId = widgetIdRef.current;
      widgetIdRef.current = null;
      if (widgetId && window.turnstile) {
        try {
          window.turnstile.remove(widgetId);
        } catch {
          // Ignore teardown errors when DOM already unmounted.
        }
      }
    };
  }, [siteKey, action, reloadNonce]);

  useEffect(() => {
    if (resetKey === 0) return;
    onTokenRef.current(null);
    const widgetId = widgetIdRef.current;
    if (widgetId && window.turnstile) {
      try {
        window.turnstile.reset(widgetId);
        queueMicrotask(() => setStatusError(null));
      } catch {
        queueMicrotask(() => setReloadNonce((n) => n + 1));
      }
    }
  }, [resetKey]);

  return (
    <div className={`w-full ${className}`.trim()}>
      <div
        ref={containerRef}
        data-testid="turnstile-widget"
        className="min-h-[65px] w-full flex items-center justify-center rounded-2xl overflow-hidden"
      />
      {statusError && (
        <div
          role="alert"
          className="mt-2 flex items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
        >
          <span>{statusError}</span>
          <button
            type="button"
            onClick={() => {
              setStatusError(null);
              const widgetId = widgetIdRef.current;
              if (widgetId && window.turnstile) {
                try {
                  window.turnstile.reset(widgetId);
                  return;
                } catch {
                  // Fall through to full reload
                }
              }
              setReloadNonce((n) => n + 1);
            }}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 font-semibold text-white hover:bg-white/10 cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" aria-hidden="true" />
            <span>Retry</span>
          </button>
        </div>
      )}
    </div>
  );
}
