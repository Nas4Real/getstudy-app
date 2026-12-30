/**
 * GetStudy CANARY Full Diagnostic Trace Recorder.
 *
 * Non-blocking, service-role-only writer into `public.record_ai_canary_debug_trace`
 * (`course_ai.canary_debug_traces`).
 *
 * Hard Security & Privacy Invariants:
 * - NEVER writes to stdout/Vercel logs or Sentry (zero-PII runtime log boundary preserved).
 * - Server checks environment + optional opt-out env var (`GETSTUDY_AI_CANARY_TRACE_CAPTURE=false`),
 *   and the Postgres RPC enforces the authoritative DB-level fail-closed gate:
 *     * Refuses ALL writes when `course_ai.release_posture.posture = 'GO'`.
 *     * In `production`, ONLY persists for active allowlisted CANARY accounts while `posture = 'CANARY'`.
 * - Bounded payload truncation + try/catch isolation so tracing NEVER fails or slows student requests.
 */

import type { Json } from '@backend/database.types';
import { getServiceRoleSupabase } from '../supabase/service.ts';
import { resolveLiveTutorRuntimeConfig } from './live-tutor.ts';

export interface CanaryDebugTraceInput {
  readonly correlationId: string;
  readonly ownerId: string;
  readonly conversationId?: string | null;
  readonly routeEvent: string;
  readonly routeIntent?: string | null;
  readonly outcome: 'ok' | 'fallback' | 'denied' | 'error';
  readonly failureCode?: string | null;
  readonly routeTier?: 'local' | 'affordable' | 'premium' | null;
  readonly activeProfile?: string | null;
  readonly endpointId?: string | null;
  readonly modelRevision?: string | null;
  readonly providerName?: string | null;
  readonly schemaVersion?: string | null;
  readonly activeSkill?: string | null;
  readonly detectedLanguage?: string | null;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningOutputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly settledMicroUsd?: number;
  readonly totalMs?: number;
  readonly promptText?: string | null;
  readonly inputContext?: Record<string, unknown> | null;
  readonly systemPromptMeta?: Record<string, unknown> | null;
  readonly rawModelOutput?: string | null;
  readonly responsePayload?: unknown;
  readonly stages?: readonly unknown[];
  readonly attempts?: readonly unknown[];
}

function safeJsonValue(value: unknown, fallback: Json): Json {
  if (value === undefined || value === null) return fallback;
  try {
    return JSON.parse(
      JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
    ) as Json;
  } catch {
    return fallback;
  }
}

export async function recordCanaryDebugTrace(input: CanaryDebugTraceInput): Promise<void> {
  if (process.env.GETSTUDY_AI_CANARY_TRACE_CAPTURE === 'false') return;
  try {
    const cfg = resolveLiveTutorRuntimeConfig();
    if (!cfg.environment) return;
    const serviceClient = getServiceRoleSupabase();
    if (!serviceClient) return;

    const toNonNegInt = (n: number | undefined): number =>
      typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.min(2_147_483_647, Math.round(n)) : 0;

    await serviceClient.rpc('record_ai_canary_debug_trace', {
      p_correlation_id: input.correlationId.slice(0, 128),
      p_owner_id: input.ownerId,
      p_conversation_id: input.conversationId ?? undefined,
      p_environment: cfg.environment,
      p_route_event: input.routeEvent.slice(0, 80),
      p_route_intent: input.routeIntent ? input.routeIntent.slice(0, 80) : undefined,
      p_outcome: input.outcome,
      p_failure_code: input.failureCode ? input.failureCode.slice(0, 80) : undefined,
      p_route_tier: input.routeTier ?? undefined,
      p_active_profile: input.activeProfile ? input.activeProfile.slice(0, 40) : undefined,
      p_endpoint_id: input.endpointId ? input.endpointId.slice(0, 128) : undefined,
      p_model_revision: input.modelRevision ? input.modelRevision.slice(0, 160) : undefined,
      p_provider_name: input.providerName ? input.providerName.slice(0, 120) : undefined,
      p_schema_version: input.schemaVersion ? input.schemaVersion.slice(0, 24) : undefined,
      p_active_skill: input.activeSkill ? input.activeSkill.slice(0, 64) : undefined,
      p_detected_language: input.detectedLanguage ? input.detectedLanguage.slice(0, 16) : undefined,
      p_input_tokens: toNonNegInt(input.inputTokens),
      p_output_tokens: toNonNegInt(input.outputTokens),
      p_reasoning_output_tokens: toNonNegInt(input.reasoningOutputTokens),
      p_cached_input_tokens: toNonNegInt(input.cachedInputTokens),
      p_settled_micro_usd: toNonNegInt(input.settledMicroUsd),
      p_total_ms: toNonNegInt(input.totalMs),
      p_prompt_text: typeof input.promptText === 'string' ? input.promptText.slice(0, 4000) : undefined,
      p_input_context: safeJsonValue(input.inputContext, {}),
      p_system_prompt_meta: safeJsonValue(input.systemPromptMeta, {}),
      p_raw_model_output:
        typeof input.rawModelOutput === 'string' ? input.rawModelOutput.slice(0, 24_000) : undefined,
      p_response_payload: safeJsonValue(input.responsePayload, {}),
      p_stages: safeJsonValue(input.stages ?? [], []),
      p_attempts: safeJsonValue(input.attempts ?? [], []),
    });
  } catch {
    // Diagnostic trace recording must never impact student requests.
  }
}
