import { logServerEvent } from '../observability.ts';
import { isBotIdEnabledForRuntime, type BotIdRuntimeEnv } from './botid-routes.ts';

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' };

export interface BotIdVerdict {
  readonly isBot: boolean;
  readonly isHuman?: boolean;
  readonly isVerifiedBot?: boolean;
  readonly bypassed?: boolean;
}

export interface VerifyBotIdOptions {
  readonly env?: BotIdRuntimeEnv;
  readonly checkFn?: () => Promise<BotIdVerdict>;
  readonly correlationId?: string;
}

async function runDefaultBotIdCheck(): Promise<BotIdVerdict> {
  const { checkBotId } = await import('botid/server');
  return checkBotId({ advancedOptions: { checkLevel: 'basic' } });
}

/**
 * Evaluates Vercel BotID Basic on Vercel-hosted production/preview requests.
 * Returns a 403 Response when a confirmed bot verdict is returned, or null
 * when allowed (or when running outside Vercel / during transient OIDC errors).
 */
export async function verifyBotIdIfHosted(
  routeScope: string,
  options?: VerifyBotIdOptions,
): Promise<Response | null> {
  const env = options?.env ?? {
    VERCEL: process.env.VERCEL,
    BOTID_DISABLED: process.env.BOTID_DISABLED,
    NODE_ENV: process.env.NODE_ENV,
  };
  if (!isBotIdEnabledForRuntime(env)) {
    return null;
  }

  try {
    const verdict = await (options?.checkFn ?? runDefaultBotIdCheck)();
    if (verdict.isBot) {
      logServerEvent({
        level: 'warn',
        scope: routeScope,
        event: 'botid_blocked',
        status: 403,
        outcome: 'denied',
        errorCode: 'bot_verification_failed',
        correlationId: options?.correlationId,
        entryPoint: 'http',
      });
      return Response.json(
        { error: { code: 'bot_verification_failed' } },
        {
          status: 403,
          headers: options?.correlationId
            ? { ...NO_STORE_HEADERS, 'X-Request-Id': options.correlationId }
            : NO_STORE_HEADERS,
        },
      );
    }
    return null;
  } catch {
    // Fail open on transient Vercel OIDC / BotID upstream errors so existing
    // session + MFA + rate-limit + ledger fences continue serving authenticated
    // students without an outage, while logging a zero-PII diagnostic event.
    logServerEvent({
      level: 'warn',
      scope: routeScope,
      event: 'botid_check_error',
      outcome: 'unavailable',
      errorCode: 'botid_check_error',
      correlationId: options?.correlationId,
      entryPoint: 'http',
    });
    return null;
  }
}
