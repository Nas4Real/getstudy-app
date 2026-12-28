import { FatalError } from 'workflow';
import {
  assertPseudonymousWorkflowPayload,
  type PseudonymousWorkflowStageInput,
  type PseudonymousWorkflowStageResult,
} from '@/lib/ai/v83-durable-workflow';

/**
 * Paid-provider-pattern step qualification template.
 *
 * CRITICAL FINANCIAL INVARIANT (Master Plan v2.1 — PR B0):
 * Every paid provider step MUST configure `maxRetries = 0` so Vercel Workflow NEVER
 * automatically retries a step after a crash, timeout, or partial response.
 * Any recovery happens strictly through the atomic Supabase DB claim/checkpoint ledger.
 */
async function runQualificationPaidBoundaryStep(
  input: PseudonymousWorkflowStageInput,
): Promise<PseudonymousWorkflowStageResult> {
  'use step';

  // Enforce zero student content / zero content-derived digests at step boundary.
  try {
    assertPseudonymousWorkflowPayload(input);
  } catch {
    throw new FatalError('workflow_privacy_boundary_violation');
  }

  console.info('[v83-qualification-step] executing pseudonymous boundary check', {
    runId: input.runId,
    stageName: input.stageName,
    repairGen: input.repairGen,
    deploymentEpoch: input.deploymentEpoch,
  });

  if (input.stageName !== 'qualification_probe') {
    throw new FatalError('unsupported_qualification_stage');
  }

  const result: PseudonymousWorkflowStageResult = {
    runId: input.runId,
    stageName: input.stageName,
    repairGen: input.repairGen,
    outcome: 'settled_checkpointed',
    disclosureAllowed: false,
    reasonCode: 'qualification_probe_ok',
  };
  assertPseudonymousWorkflowPayload(result);
  return result;
}

// Mandatory zero-retry guard for paid-boundary steps (PR B0).
runQualificationPaidBoundaryStep.maxRetries = 0;

/**
 * PR B0 Qualification Workflow (Vercel Workflow SDK v5, `cdg1`, `experimental_retention: 0`).
 *
 * Accepts ONLY randomly generated pseudonymous IDs (`runId`, `stageName`, `repairGen`,
 * `deploymentEpoch`) — zero student prose, zero document metadata, zero content digests.
 */
export async function v83QualificationWorkflow(
  input: PseudonymousWorkflowStageInput,
): Promise<PseudonymousWorkflowStageResult> {
  'use workflow';

  console.info('[v83-qualification-workflow] starting pseudonymous run', {
    runId: input.runId,
    stageName: input.stageName,
    repairGen: input.repairGen,
    deploymentEpoch: input.deploymentEpoch,
  });

  const stepResult = await runQualificationPaidBoundaryStep(input);
  return stepResult;
}
