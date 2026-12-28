import { FatalError } from 'workflow';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import type { ServiceRoleRpcClient } from '@/lib/ai/runtime-ledger';
import {
  assertPseudonymousWorkflowPayload,
  sanitizeOpaqueReasonCode,
} from '@/lib/ai/v83-durable-workflow';
import {
  createV83VerifiedStemDbPort,
  type PseudonymousV83RunInput,
  type PseudonymousV83RunOutcome,
} from '@/lib/ai/v83-verified-stem';

/**
 * Paid-boundary step for PR B2a Basic Durable Verified STEM (`maxRetries = 0`).
 *
 * Strictly enforces:
 * - Zero student prose and zero content-derived digests in Workflow inputs/outputs.
 * - `maxRetries = 0` so Vercel Workflow NEVER blindly retries a paid Solver/Critic step.
 * - Loads authorized manifest from RLS-protected Supabase (`eu-west-3`), verifies live
 *   database controls (`v83_deployment_controls`, `emergency_controls`, `release_posture`,
 *   `deadline_utc`, `cancel_requested_at`, and live source authorization), and fails closed
 *   when external providers are unconfigured or disabled (`NO_GO`).
 */
async function executeV83BasicStemStep(
  input: PseudonymousV83RunInput,
): Promise<PseudonymousV83RunOutcome> {
  'use step';

  try {
    assertPseudonymousWorkflowPayload(input);
  } catch {
    throw new FatalError('workflow_privacy_boundary_violation');
  }

  console.info('[v83-verified-stem-step] starting pseudonymous run step', {
    runId: input.runId,
    deploymentEpoch: input.deploymentEpoch,
  });

  const serviceClient = getServiceRoleSupabase();
  if (!serviceClient) {
    return {
      runId: input.runId,
      studentVisibleState: 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: 'service_role_unconfigured',
    };
  }

  const db = createV83VerifiedStemDbPort(serviceClient as unknown as ServiceRoleRpcClient);
  const run = await db.loadRunForWorker(input.runId, input.deploymentEpoch);
  if (!run) {
    return {
      runId: input.runId,
      studentVisibleState: 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: 'run_not_found',
    };
  }

  if (run.studentVisibleState === 'cancelled' || run.cancelRequestedAt !== null) {
    return {
      runId: run.runId,
      studentVisibleState: 'cancelled',
      verificationLabel: null,
      reasonCode: 'run_cancelled',
    };
  }

  if (run.gateBlockedReason || !run.sourcesAuthorized || !run.manifest) {
    const reason = sanitizeOpaqueReasonCode(
      run.gateBlockedReason ?? (!run.sourcesAuthorized ? 'source_revoked' : 'manifest_unavailable'),
      'gate_blocked',
    );
    const state = reason === 'deadline_exceeded' ? 'expired' : 'failed';
    await db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: state,
      reasonCode: reason,
    });
    return {
      runId: run.runId,
      studentVisibleState: state,
      verificationLabel: 'verification_inconclusive',
      reasonCode: reason,
    };
  }

  // Fail closed when OpenRouter provider credentials are not enabled in this deployment (Production NO_GO!).
  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim() ?? '';
  if (!openRouterKey) {
    await db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: 'failed',
      financialState: 'idle',
      reasonCode: 'provider_not_configured',
    });
    const out: PseudonymousV83RunOutcome = {
      runId: run.runId,
      studentVisibleState: 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: 'provider_not_configured',
    };
    assertPseudonymousWorkflowPayload(out);
    return out;
  }

  // Provider runtime execution requires live Studio endpoint profiles wired via Phase A/B hosted activation.
  await db.markRunTerminal({
    runId: run.runId,
    ownerId: run.ownerId,
    studentVisibleState: 'failed',
    financialState: 'idle',
    reasonCode: 'v83_provider_profiles_pending_activation',
  });
  const outcome: PseudonymousV83RunOutcome = {
    runId: run.runId,
    studentVisibleState: 'failed',
    verificationLabel: 'verification_inconclusive',
    reasonCode: 'v83_provider_profiles_pending_activation',
  };
  assertPseudonymousWorkflowPayload(outcome);

  console.info('[v83-verified-stem-step] finished pseudonymous run step', {
    runId: outcome.runId,
    studentVisibleState: outcome.studentVisibleState,
    reasonCode: outcome.reasonCode,
  });
  return outcome;
}

// Mandatory zero-retry guard for paid-boundary steps (PR B0 / PR B2a).
executeV83BasicStemStep.maxRetries = 0;

/**
 * PR B2a Durable Verified STEM Workflow (Vercel Workflow SDK v5, `cdg1`, `experimental_retention: 0`).
 *
 * Accepts ONLY randomly generated pseudonymous `{ runId, deploymentEpoch }`.
 * All student questions, course excerpts, revisions, and check receipts stay in RLS-protected Supabase.
 */
export async function v83VerifiedStemWorkflow(
  input: PseudonymousV83RunInput,
): Promise<PseudonymousV83RunOutcome> {
  'use workflow';

  console.info('[v83-verified-stem-workflow] starting durable run', {
    runId: input.runId,
    deploymentEpoch: input.deploymentEpoch,
  });

  const outcome = await executeV83BasicStemStep(input);
  return outcome;
}
