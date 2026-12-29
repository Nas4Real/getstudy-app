import { createHash } from 'node:crypto';
import { EXECUTION_ENVELOPE_DEFAULTS } from './execution-envelope.ts';
import {
  MVP_ROUTE_ENVELOPES,
  PREMIUM_STANDARD_HARD_SECONDS,
  PREMIUM_STANDARD_MAX_RESERVED_MICRO_USD,
} from './gateway-policy.ts';

/**
 * Server-only stable AI runtime contract fingerprint (F14 / A03).
 *
 * Hashes the AI-critical behavioral contract (envelope timings, financial caps,
 * schema version, strict ZDR policy invariants) rather than raw VERCEL_GIT_COMMIT_SHA
 * so unrelated UI/CSS deploys never falsely trigger a continuous GO drift revert,
 * while any genuine change to AI runtime safety/financial/schema guarantees produces
 * a new digest requiring renewed GO attestation.
 */
export const AI_RUNTIME_CONTRACT_VERSION = 'getstudy-ai-contract-v4.2';

export function computeAiRuntimeContractSha256(): string {
  const canonical = JSON.stringify({
    contractVersion: AI_RUNTIME_CONTRACT_VERSION,
    tutorAnswerSchema: 'getstudy_tutor_answer_v1',
    studioConfigSchema: 'ai-studio-config-v1',
    reviewBindingVersion: 'studio-review-v2',
    zdrRequired: true,
    allowDataCollection: false,
    allowFallbacks: false,
    executionEnvelope: EXECUTION_ENVELOPE_DEFAULTS,
    routeCaps: {
      standardMaxReservedMicroUsd: MVP_ROUTE_ENVELOPES.standard.maxReservedMicroUsd.toString(),
      premiumMaxReservedMicroUsd: PREMIUM_STANDARD_MAX_RESERVED_MICRO_USD.toString(),
      premiumHardSeconds: PREMIUM_STANDARD_HARD_SECONDS,
    },
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
