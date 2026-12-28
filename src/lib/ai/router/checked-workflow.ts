import { createHash } from 'node:crypto';
import {
  evaluateJointContextPreflight,
  revalidatePostDraftCriticBudget,
  type JointContextPreflightInput,
} from '../context-budget.ts';
import {
  runIndependentCriticVerification,
  validateCriticIndependence,
  type CoverageCriticAdapter,
  type EndpointIndependenceProfile,
  type RunCriticVerificationResult,
} from '../critic-verifier.ts';
import {
  createAnswerRevision,
  evaluatePublicationGate,
  validateDeliveryFenceMatchesSnapshot,
  type AnswerRevision,
  type CheckReceipt,
  type DeliveryFenceState,
  type MultimodalImageAttachment,
  type ProblemSnapshot,
  type PublicationGateResult,
  type VisibleAnswerBlock,
} from '../publication-gate.ts';
import { filterAuthorizedVisionCrops } from '../vision-crop-guard.ts';
import type { WorkflowEnvelopePort } from '../runtime-ledger.ts';

// ============================================================================
// Sprint 3 (T3.4 / F03, F04, F32, F57): Whole-Workflow Atomic Envelope,
// Joint Context Preflight, Independent V2 Critic & Bounded Repair+Recheck.
// ============================================================================

export interface CheckedWorkflowSolverResponse {
  readonly status: 'completed' | 'failed_unbilled' | 'uncertain';
  readonly receiptId: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly blocks?: readonly VisibleAnswerBlock[];
  readonly httpStatus?: number | null;
  readonly retryAfterSec?: number | null;
  readonly reportedMicroUsd?: bigint | null;
  readonly servedModelRevision?: string | null;
  readonly cachedInputTokens?: number | null;
  readonly reasoningOutputTokens?: number | null;
  readonly error?: string;
}

export interface CheckedWorkflowSolverAdapter {
  solve(args: {
    readonly attemptId: string;
    readonly mode: 'initial' | 'repair';
    readonly question: string;
    readonly priorErrors?: readonly string[];
    readonly images?: readonly MultimodalImageAttachment[];
    readonly maxOutputTokens?: number;
  }): Promise<CheckedWorkflowSolverResponse>;
}

export interface ExecuteCheckedWorkflowInput {
  readonly actor: {
    readonly userId: string;
    readonly runId: string | null;
    readonly periodKey: string;
    readonly idempotencyKey: string;
    readonly quotaGroup?: 'student_pool' | 'shared_pool';
  };
  readonly question: string;
  readonly authorizedEvidenceTexts: readonly string[];
  readonly criticSystemInstructions: string;
  readonly snapshot: ProblemSnapshot;
  readonly deliveryFence: DeliveryFenceState;
  /**
   * Optional live Fence 1 (pre_disclosure) / Fence 2 (pre_release) evaluator (#9, X-1d1f66bc1c).
   * Invoked immediately before EVERY external provider call and before ANY answer release.
   */
  readonly evaluateDeliveryFence?: (
    phase: 'pre_disclosure' | 'pre_release',
  ) => Promise<DeliveryFenceState> | DeliveryFenceState;
  readonly solverProfile: EndpointIndependenceProfile;
  readonly criticProfile: EndpointIndependenceProfile;
  readonly originalCrops?: readonly MultimodalImageAttachment[];
  readonly sharedOcrOnly?: boolean;
  readonly solverCapability?: string;
  readonly criticCapability?: string;
  readonly estSolverInputTokens: number;
  readonly estSolverOutputTokens: number;
  readonly estCriticInputTokens: number;
  readonly estCriticOutputTokens: number;
  readonly jointContextPreflight: JointContextPreflightInput;
  readonly maxRepairs?: 0 | 1;
  readonly envelopePort: WorkflowEnvelopePort;
  readonly solverAdapter: CheckedWorkflowSolverAdapter;
  readonly criticAdapter: CoverageCriticAdapter;
}

export interface ExecuteCheckedWorkflowResult {
  readonly status: 'published_checked' | 'draft_scoped_only' | 'blocked' | 'degraded_unverified';
  readonly reason: string;
  readonly solverDispatched: boolean;
  readonly criticDispatched: boolean;
  readonly repairAttempted: boolean;
  readonly repairRechecked: boolean;
  readonly quarantinedUncertain: boolean;
  readonly envelopeId: string | null;
  readonly repairEnvelopeId: string | null;
  readonly answerRevision: AnswerRevision | null;
  readonly criticResult: RunCriticVerificationResult | null;
  readonly gate: PublicationGateResult | null;
}

function wfSha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Orchestrates a complete V8.3 checked scientific turn:
 *   1. Independence preflight (endpoint + modelFamily + ZDR host + upright crop).
 *   2. Joint solver + critic context fit preflight BEFORE any reserve or solver egress.
 *   3. Atomic whole-workflow envelope reservation (solver + mandatory V2 critic).
 *   4. Solver leaf conversion -> claim -> dispatch -> settle (uncertain quarantines w/ 0 retry).
 *   5. Exact post-draft serialized critic context revalidation (no silent truncation).
 *   6. Independent V2 critic leaf conversion -> claim -> verify -> settle.
 *   7. Optional bounded repair (`maxRepairs <= 1`, default 0): reserves atomic repair+recheck
 *      envelope FIRST, invalidates prior AnswerRevision completely, rechecks whole repaired draft.
 *   8. Authoritative Publication Gate evaluation + release of any remaining unclaimed parent hold.
 */
export async function executeCheckedWorkflow(
  input: ExecuteCheckedWorkflowInput,
): Promise<ExecuteCheckedWorkflowResult> {
  const maxRepairs = input.maxRepairs === 1 ? 1 : 0;
  const quotaGroup = input.actor.quotaGroup ?? 'student_pool';
  const solverCap = input.solverCapability ?? 'vision_tutor';
  const criticCap = input.criticCapability ?? 'decision';

  const makeDegraded = (
    reason: string,
    extra: Partial<ExecuteCheckedWorkflowResult> = {},
  ): ExecuteCheckedWorkflowResult => ({
    status: 'degraded_unverified',
    reason,
    solverDispatched: false,
    criticDispatched: false,
    repairAttempted: false,
    repairRechecked: false,
    quarantinedUncertain: false,
    envelopeId: null,
    repairEnvelopeId: null,
    answerRevision: null,
    criticResult: null,
    gate: null,
    ...extra,
  });

  const resolveFreshFence = async (
    phase: 'pre_disclosure' | 'pre_release',
  ): Promise<{ readonly ok: boolean; readonly fence: DeliveryFenceState; readonly reason: string }> => {
    const isProductionRuntime =
      process.env.VERCEL_ENV === 'production' || process.env.GETSTUDY_AI_ENVIRONMENT === 'production';
    if (!input.evaluateDeliveryFence && isProductionRuntime) {
      return {
        ok: false,
        fence: { ...input.deliveryFence, sessionLive: false },
        reason: 'live_delivery_fence_required_in_production',
      };
    }
    let fence: DeliveryFenceState;
    try {
      fence = input.evaluateDeliveryFence
        ? await input.evaluateDeliveryFence(phase)
        : input.deliveryFence;
    } catch {
      return {
        ok: false,
        fence: { ...input.deliveryFence, sessionLive: false },
        reason: 'delivery_fence_unavailable',
      };
    }
    const check = validateDeliveryFenceMatchesSnapshot(input.snapshot, fence, input.actor.userId);
    return {
      ok: check.ok,
      fence,
      reason: check.reasons.join(',') || 'ok',
    };
  };

  // Helper for Fence-2-guarded degraded exits: NEVER return answerRevision or criticResult if Fence 2 fails (#9, F-cad21d100f).
  const makeFenceGuardedDegraded = async (
    reason: string,
    extra: Partial<ExecuteCheckedWorkflowResult> = {},
  ): Promise<ExecuteCheckedWorkflowResult> => {
    if (extra.answerRevision || extra.criticResult) {
      const f2 = await resolveFreshFence('pre_release');
      if (!f2.ok) {
        return makeDegraded(f2.reason, { ...extra, answerRevision: null, criticResult: null });
      }
    }
    return makeDegraded(reason, extra);
  };

  // 0. Mandatory Fence 1 (pre-disclosure) + actor-owner identity check BEFORE any reserve or egress (#9).
  const preflightFence = await resolveFreshFence('pre_disclosure');
  if (!preflightFence.ok) {
    return makeDegraded(preflightFence.reason);
  }

  // 0b. Cryptographically validate and filter originalCrops ONCE at preflight (#10, X-ad5fd610bd).
  const authorizedCropDigests = new Set(input.snapshot.authorizedOriginalCropDigests ?? []);
  const cropFilter = filterAuthorizedVisionCrops(input.originalCrops, authorizedCropDigests);
  const safeOriginalCrops = cropFilter.valid.length > 0 ? cropFilter.valid : undefined;

  // 1. Failure-domain & crop independence preflight BEFORE any ledger reservation or network call.
  const independence = validateCriticIndependence({
    solver: input.solverProfile,
    critic: input.criticProfile,
    snapshot: input.snapshot,
    originalCrops: safeOriginalCrops,
    sharedOcrOnly: input.sharedOcrOnly,
    role: 'V2',
  });
  if (!independence.ok) {
    return makeDegraded(independence.reasonCode);
  }

  // 2. Joint solver + critic context feasibility preflight BEFORE reserving or dispatching solver.
  const preflight = evaluateJointContextPreflight(input.jointContextPreflight);
  if (!preflight.ok) {
    return makeDegraded(preflight.code);
  }

  // 3. Atomic whole-workflow envelope reservation covering BOTH solver AND mandatory V2 critic.
  const payloadHash = wfSha256(
    JSON.stringify({
      q: input.question,
      snap: input.snapshot.questionDigest,
      solver: input.solverProfile.endpointId,
      critic: input.criticProfile.endpointId,
    }),
  );
  const envReserve = await input.envelopePort.reserveEnvelope({
    userId: input.actor.userId,
    runId: input.actor.runId,
    workflowKind: safeOriginalCrops?.length ? 'solve_vision_with_v2' : 'solve_with_v2',
    quotaGroup,
    periodKey: input.actor.periodKey,
    payloadSha256: payloadHash,
    idempotencyKey: `${input.actor.idempotencyKey}:wf`,
    stages: [
      {
        stageName: 'solver',
        endpointId: input.solverProfile.endpointId,
        capability: solverCap,
        estInputTokens: input.estSolverInputTokens,
        estOutputTokens: input.estSolverOutputTokens,
      },
      {
        stageName: 'critic_v2',
        endpointId: input.criticProfile.endpointId,
        capability: criticCap,
        estInputTokens: input.estCriticInputTokens,
        estOutputTokens: input.estCriticOutputTokens,
      },
    ],
  });
  if ('error' in envReserve) {
    return makeDegraded(`workflow_envelope_denied:${envReserve.error}`);
  }
  const envelopeId = envReserve.envelopeId;

  // 4. Stage 0: Convert parent hold -> Solver leaf -> Claim -> Solve -> Settle.
  const solverLeaf = await input.envelopePort.convertToLeaf({
    envelopeId,
    userId: input.actor.userId,
    stageIndex: 0,
    stageName: 'solver',
    endpointId: input.solverProfile.endpointId,
    capability: solverCap,
    payloadSha256: wfSha256(`${payloadHash}:solver`),
    idempotencyKey: `${input.actor.idempotencyKey}:stage0`,
    estInputTokens: input.estSolverInputTokens,
    estOutputTokens: input.estSolverOutputTokens,
  });
  if ('error' in solverLeaf) {
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded(`solver_leaf_denied:${solverLeaf.error}`, { envelopeId });
  }

  const solverClaim = await input.envelopePort.claimLeafDispatch(
    envelopeId,
    solverLeaf.attemptId,
    input.actor.userId,
  );
  if ('error' in solverClaim) {
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded(`solver_claim_denied:${solverClaim.error}`, { envelopeId });
  }

  // Fresh Fence 1 immediately before initial solver external disclosure (#9, A8).
  const preSolverFence = await resolveFreshFence('pre_disclosure');
  if (!preSolverFence.ok) {
    await input.envelopePort.settleLeaf({
      envelopeId,
      attemptId: solverLeaf.attemptId,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'failed_unbilled',
      httpStatus: null,
      retryAfterSec: null,
    });
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded(preSolverFence.reason, { envelopeId });
  }

  let solverResp: CheckedWorkflowSolverResponse;
  try {
    solverResp = await input.solverAdapter.solve({
      attemptId: solverLeaf.attemptId,
      mode: 'initial',
      question: input.question,
      images: safeOriginalCrops,
      maxOutputTokens: input.estSolverOutputTokens,
    });
  } catch {
    await input.envelopePort.settleLeaf({
      envelopeId,
      attemptId: solverLeaf.attemptId,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: 'uncertain',
      httpStatus: 500,
      retryAfterSec: null,
    });
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded('solver_adapter_exception', {
      solverDispatched: true,
      quarantinedUncertain: true,
      envelopeId,
    });
  }

  const solverSettle = await input.envelopePort.settleLeaf({
    envelopeId,
    attemptId: solverLeaf.attemptId,
    receiptId: solverResp.receiptId,
    inputTokens: solverResp.inputTokens,
    outputTokens: solverResp.outputTokens,
    outcome: solverResp.status === 'completed' ? 'settled' : solverResp.status,
    httpStatus:
      solverResp.httpStatus ??
      (solverResp.status === 'completed' ? 200 : solverResp.status === 'failed_unbilled' ? 502 : 504),
    retryAfterSec: solverResp.retryAfterSec ?? null,
    reportedMicroUsd: solverResp.reportedMicroUsd ?? null,
    servedModelRevision: solverResp.servedModelRevision ?? null,
    cachedInputTokens: solverResp.cachedInputTokens ?? null,
    reasoningOutputTokens: solverResp.reasoningOutputTokens ?? null,
  });

  if (solverResp.status === 'uncertain') {
    // Transport uncertainty: release ONLY unclaimed critic hold (uncertain solver hold retained!), 0 retry!
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded('solver_transport_uncertain_quarantined', {
      solverDispatched: true,
      quarantinedUncertain: true,
      envelopeId,
    });
  }

  if ('error' in solverSettle || solverSettle.envelopeHaltedOverReserve) {
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded(
      'error' in solverSettle ? `solver_settle_failed:${solverSettle.error}` : 'envelope_halted_over_reserve',
      { solverDispatched: true, envelopeId },
    );
  }

  if (solverResp.status !== 'completed' || !solverResp.blocks || solverResp.blocks.length === 0) {
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeDegraded(solverResp.error ?? 'solver_failed_unbilled', {
      solverDispatched: true,
      envelopeId,
    });
  }

  const initialRevision = createAnswerRevision({
    revisionId: `${input.actor.idempotencyKey}:rev1`,
    solverEndpointId: input.solverProfile.endpointId,
    solverModelFamily: input.solverProfile.modelFamily,
    blocks: solverResp.blocks,
  });

  // 5. Exact post-draft serialized critic context revalidation (NO silent truncation!).
  const serializedVisibleDraft = initialRevision.blocks.map((b) => b.content).join('\n\n');
  const postDraftFit = revalidatePostDraftCriticBudget({
    criticSystemInstructions: input.criticSystemInstructions,
    originalQuestion: input.question,
    mandatoryEvidenceTexts: input.authorizedEvidenceTexts,
    visibleDraftText: serializedVisibleDraft,
    visualMediaUnits: input.jointContextPreflight.visualMediaUnits,
    criticOutputHeadroomUnits: input.jointContextPreflight.criticOutputHeadroomUnits,
    criticCapUnits: input.jointContextPreflight.criticCapUnits,
    maxVisualMediaUnits: input.jointContextPreflight.maxVisualMediaUnits,
  });
  if (!postDraftFit.ok) {
    await input.envelopePort.releaseUnused(envelopeId, input.actor.userId);
    return makeFenceGuardedDegraded(postDraftFit.code, {
      solverDispatched: true,
      envelopeId,
      answerRevision: initialRevision,
    });
  }

  // Ledger-bound single-leaf critic runner: 1 claimed leaf = at most 1 remote call.
  // Any 1-shot reasoning-starvation retry MUST first settle leaf 1 honestly, then reserve/convert/claim a brand-new retry leaf.
  const runLedgerBoundCritic = async (args: {
    readonly targetEnvelopeId: string;
    readonly stageIndex: number;
    readonly stageName: string;
    readonly stageIdemKey: string;
    readonly revision: AnswerRevision;
  }): Promise<
    | { readonly ok: true; readonly result: RunCriticVerificationResult }
    | {
        readonly ok: false;
        readonly dispatched: boolean;
        readonly quarantinedUncertain: boolean;
        readonly reason: string;
      }
  > => {
    const leaf = await input.envelopePort.convertToLeaf({
      envelopeId: args.targetEnvelopeId,
      userId: input.actor.userId,
      stageIndex: args.stageIndex,
      stageName: args.stageName,
      endpointId: input.criticProfile.endpointId,
      capability: criticCap,
      payloadSha256: wfSha256(`${payloadHash}:${args.stageName}:${args.revision.answerDigest}`),
      idempotencyKey: args.stageIdemKey,
      estInputTokens: input.estCriticInputTokens,
      estOutputTokens: input.estCriticOutputTokens,
    });
    if ('error' in leaf) {
      await input.envelopePort.releaseUnused(args.targetEnvelopeId, input.actor.userId);
      return { ok: false, dispatched: false, quarantinedUncertain: false, reason: `critic_leaf_denied:${leaf.error}` };
    }

    const claim = await input.envelopePort.claimLeafDispatch(
      args.targetEnvelopeId,
      leaf.attemptId,
      input.actor.userId,
    );
    if ('error' in claim) {
      await input.envelopePort.releaseUnused(args.targetEnvelopeId, input.actor.userId);
      return { ok: false, dispatched: false, quarantinedUncertain: false, reason: `critic_claim_denied:${claim.error}` };
    }

    // Fresh Fence 1 immediately before critic external disclosure (#9, A8).
    const preCriticFence = await resolveFreshFence('pre_disclosure');
    if (!preCriticFence.ok) {
      await input.envelopePort.settleLeaf({
        envelopeId: args.targetEnvelopeId,
        attemptId: leaf.attemptId,
        receiptId: null,
        inputTokens: 0,
        outputTokens: 0,
        outcome: 'failed_unbilled',
        httpStatus: null,
        retryAfterSec: null,
      });
      await input.envelopePort.releaseUnused(args.targetEnvelopeId, input.actor.userId);
      return { ok: false, dispatched: false, quarantinedUncertain: false, reason: preCriticFence.reason };
    }

    let cResult: RunCriticVerificationResult;
    try {
      cResult = await runIndependentCriticVerification({
        snapshot: input.snapshot,
        answerRevision: args.revision,
        solverProfile: input.solverProfile,
        criticProfile: input.criticProfile,
        question: input.question,
        authorizedEvidenceText: input.authorizedEvidenceTexts.join('\n\n'),
        originalCrops: safeOriginalCrops,
        sharedOcrOnly: input.sharedOcrOnly,
        role: 'V2',
        adapter: input.criticAdapter,
        allowStarvationRetry: false,
        reasoningMode: 'bounded_max_tokens',
        maxOutputTokens: input.estCriticOutputTokens,
      });
    } catch {
      await input.envelopePort.settleLeaf({
        envelopeId: args.targetEnvelopeId,
        attemptId: leaf.attemptId,
        receiptId: null,
        inputTokens: 0,
        outputTokens: 0,
        outcome: 'uncertain',
        httpStatus: 500,
        retryAfterSec: null,
      });
      await input.envelopePort.releaseUnused(args.targetEnvelopeId, input.actor.userId);
      return { ok: false, dispatched: true, quarantinedUncertain: true, reason: 'critic_adapter_exception' };
    }

    const tel = cResult.telemetry;
    const settleRes = await input.envelopePort.settleLeaf({
      envelopeId: args.targetEnvelopeId,
      attemptId: leaf.attemptId,
      receiptId: tel?.receiptId ?? null,
      inputTokens: tel?.inputTokens ?? 0,
      outputTokens: tel?.outputTokens ?? 0,
      outcome: tel?.ledgerOutcome ?? 'uncertain',
      httpStatus: tel?.httpStatus ?? 504,
      retryAfterSec: tel?.retryAfterSec ?? null,
      reportedMicroUsd: tel?.reportedMicroUsd ?? null,
      servedModelRevision: tel?.servedModelRevision ?? null,
      cachedInputTokens: tel?.cachedInputTokens ?? null,
      reasoningOutputTokens: tel?.reasoningOutputTokens ?? null,
    });
    await input.envelopePort.releaseUnused(args.targetEnvelopeId, input.actor.userId);

    if (!tel || tel.ledgerOutcome === 'uncertain') {
      return {
        ok: false,
        dispatched: true,
        quarantinedUncertain: true,
        reason: 'critic_transport_uncertain_quarantined',
      };
    }
    if ('error' in settleRes) {
      return {
        ok: false,
        dispatched: true,
        quarantinedUncertain: false,
        reason: `critic_settle_failed:${settleRes.error}`,
      };
    }
    if (settleRes.envelopeHaltedOverReserve) {
      return {
        ok: false,
        dispatched: true,
        quarantinedUncertain: false,
        reason: 'envelope_halted_over_reserve',
      };
    }

    // Explicit ledger-reserved 1-shot starvation recovery (NEVER issues a 2nd unreserved call on leaf 1!).
    if (cResult.reasoningStarved) {
      const retryEnv = await input.envelopePort.reserveEnvelope({
        userId: input.actor.userId,
        runId: input.actor.runId,
        workflowKind: 'critic_starvation_retry',
        quotaGroup,
        periodKey: input.actor.periodKey,
        payloadSha256: wfSha256(`${payloadHash}:${args.stageName}:starve_retry:${args.revision.answerDigest}`),
        idempotencyKey: `${args.stageIdemKey}:starve_wf`,
        stages: [
          {
            stageName: `${args.stageName}_starvation_retry`,
            endpointId: input.criticProfile.endpointId,
            capability: criticCap,
            estInputTokens: input.estCriticInputTokens,
            estOutputTokens: Math.min(input.estCriticOutputTokens, 3500),
          },
        ],
      });
      if ('error' in retryEnv) {
        return { ok: true, result: cResult };
      }

      const retryLeaf = await input.envelopePort.convertToLeaf({
        envelopeId: retryEnv.envelopeId,
        userId: input.actor.userId,
        stageIndex: 0,
        stageName: `${args.stageName}_starvation_retry`,
        endpointId: input.criticProfile.endpointId,
        capability: criticCap,
        payloadSha256: wfSha256(`${payloadHash}:${args.stageName}:starve_leaf:${args.revision.answerDigest}`),
        idempotencyKey: `${args.stageIdemKey}:starve_leaf`,
        estInputTokens: input.estCriticInputTokens,
        estOutputTokens: Math.min(input.estCriticOutputTokens, 3500),
      });
      if ('error' in retryLeaf) {
        await input.envelopePort.releaseUnused(retryEnv.envelopeId, input.actor.userId);
        return { ok: true, result: cResult };
      }

      const retryClaim = await input.envelopePort.claimLeafDispatch(
        retryEnv.envelopeId,
        retryLeaf.attemptId,
        input.actor.userId,
      );
      if ('error' in retryClaim) {
        await input.envelopePort.releaseUnused(retryEnv.envelopeId, input.actor.userId);
        return { ok: true, result: cResult };
      }

      // Fresh Fence 1 immediately before critic starvation-retry external disclosure (#9, A8).
      const preRetryFence = await resolveFreshFence('pre_disclosure');
      if (!preRetryFence.ok) {
        await input.envelopePort.settleLeaf({
          envelopeId: retryEnv.envelopeId,
          attemptId: retryLeaf.attemptId,
          receiptId: null,
          inputTokens: 0,
          outputTokens: 0,
          outcome: 'failed_unbilled',
          httpStatus: null,
          retryAfterSec: null,
        });
        await input.envelopePort.releaseUnused(retryEnv.envelopeId, input.actor.userId);
        return { ok: false, dispatched: true, quarantinedUncertain: false, reason: preRetryFence.reason };
      }

      let retryRes: RunCriticVerificationResult;
      try {
        retryRes = await runIndependentCriticVerification({
          snapshot: input.snapshot,
          answerRevision: args.revision,
          solverProfile: input.solverProfile,
          criticProfile: input.criticProfile,
          question: input.question,
          authorizedEvidenceText: input.authorizedEvidenceTexts.join('\n\n'),
          originalCrops: safeOriginalCrops,
          sharedOcrOnly: input.sharedOcrOnly,
          role: 'V2',
          adapter: input.criticAdapter,
          allowStarvationRetry: false,
          reasoningMode: 'low_effort_retry',
          maxOutputTokens: Math.min(input.estCriticOutputTokens, 3500),
        });
      } catch {
        await input.envelopePort.settleLeaf({
          envelopeId: retryEnv.envelopeId,
          attemptId: retryLeaf.attemptId,
          receiptId: null,
          inputTokens: 0,
          outputTokens: 0,
          outcome: 'uncertain',
          httpStatus: 500,
          retryAfterSec: null,
        });
        await input.envelopePort.releaseUnused(retryEnv.envelopeId, input.actor.userId);
        return { ok: false, dispatched: true, quarantinedUncertain: true, reason: 'critic_retry_adapter_exception' };
      }

      const rTel = retryRes.telemetry;
      const retrySettle = await input.envelopePort.settleLeaf({
        envelopeId: retryEnv.envelopeId,
        attemptId: retryLeaf.attemptId,
        receiptId: rTel?.receiptId ?? null,
        inputTokens: rTel?.inputTokens ?? 0,
        outputTokens: rTel?.outputTokens ?? 0,
        outcome: rTel?.ledgerOutcome ?? 'uncertain',
        httpStatus: rTel?.httpStatus ?? 504,
        retryAfterSec: rTel?.retryAfterSec ?? null,
        reportedMicroUsd: rTel?.reportedMicroUsd ?? null,
        servedModelRevision: rTel?.servedModelRevision ?? null,
        cachedInputTokens: rTel?.cachedInputTokens ?? null,
        reasoningOutputTokens: rTel?.reasoningOutputTokens ?? null,
      });
      await input.envelopePort.releaseUnused(retryEnv.envelopeId, input.actor.userId);

      if (!rTel || rTel.ledgerOutcome === 'uncertain') {
        return {
          ok: false,
          dispatched: true,
          quarantinedUncertain: true,
          reason: 'critic_retry_transport_uncertain_quarantined',
        };
      }
      if ('error' in retrySettle) {
        return {
          ok: false,
          dispatched: true,
          quarantinedUncertain: false,
          reason: `critic_retry_settle_failed:${retrySettle.error}`,
        };
      }
      if (retrySettle.envelopeHaltedOverReserve) {
        return {
          ok: false,
          dispatched: true,
          quarantinedUncertain: false,
          reason: 'envelope_halted_over_reserve',
        };
      }
      return { ok: true, result: { ...retryRes, retriedAfterStarvation: true } };
    }

    return { ok: true, result: cResult };
  };

  // 6. Stage 1: Independent V2 Critic leaf conversion -> claim -> verify -> settle.
  const stage1Critic = await runLedgerBoundCritic({
    targetEnvelopeId: envelopeId,
    stageIndex: 1,
    stageName: 'critic_v2',
    stageIdemKey: `${input.actor.idempotencyKey}:stage1`,
    revision: initialRevision,
  });
  if (!stage1Critic.ok) {
    return makeFenceGuardedDegraded(stage1Critic.reason, {
      solverDispatched: true,
      criticDispatched: stage1Critic.dispatched,
      quarantinedUncertain: stage1Critic.quarantinedUncertain,
      envelopeId,
      answerRevision: initialRevision,
    });
  }
  const criticResult = stage1Critic.result;

  let finalRevision: AnswerRevision = initialRevision;
  let finalCriticResult: RunCriticVerificationResult = criticResult;
  let finalReceipts: readonly CheckReceipt[] = criticResult.receipts;
  let repairAttempted = false;
  let repairRechecked = false;
  let repairEnvelopeId: string | null = null;

  // 7. Optional bounded repair (maxRepairs <= 1): MUST atomically reserve repair + full V2 recheck
  //    BEFORE running repair, completely invalidate rev1 digest, and recheck entire repaired draft!
  if (maxRepairs === 1 && criticResult.needsRepair) {
    const repairEnv = await input.envelopePort.reserveEnvelope({
      userId: input.actor.userId,
      runId: input.actor.runId,
      workflowKind: 'repair_with_v2',
      quotaGroup,
      periodKey: input.actor.periodKey,
      payloadSha256: wfSha256(`${payloadHash}:repair:${initialRevision.answerDigest}`),
      idempotencyKey: `${input.actor.idempotencyKey}:repair_wf`,
      stages: [
        {
          stageName: 'repair',
          endpointId: input.solverProfile.endpointId,
          capability: solverCap,
          estInputTokens: input.estSolverInputTokens,
          estOutputTokens: input.estSolverOutputTokens,
        },
        {
          stageName: 'critic_recheck',
          endpointId: input.criticProfile.endpointId,
          capability: criticCap,
          estInputTokens: input.estCriticInputTokens,
          estOutputTokens: input.estCriticOutputTokens,
        },
      ],
    });

    if (!('error' in repairEnv)) {
      repairEnvelopeId = repairEnv.envelopeId;
      const repLeaf = await input.envelopePort.convertToLeaf({
        envelopeId: repairEnvelopeId,
        userId: input.actor.userId,
        stageIndex: 0,
        stageName: 'repair',
        endpointId: input.solverProfile.endpointId,
        capability: solverCap,
        payloadSha256: wfSha256(`${payloadHash}:repair:stage0`),
        idempotencyKey: `${input.actor.idempotencyKey}:repair:stage0`,
        estInputTokens: input.estSolverInputTokens,
        estOutputTokens: input.estSolverOutputTokens,
      });

      if (!('error' in repLeaf)) {
        const repClaim = await input.envelopePort.claimLeafDispatch(
          repairEnvelopeId,
          repLeaf.attemptId,
          input.actor.userId,
        );
        if (!('error' in repClaim)) {
          // Fresh Fence 1 immediately before repair solver external disclosure (#9, A8).
          const preRepairFence = await resolveFreshFence('pre_disclosure');
          if (!preRepairFence.ok) {
            await input.envelopePort.settleLeaf({
              envelopeId: repairEnvelopeId,
              attemptId: repLeaf.attemptId,
              receiptId: null,
              inputTokens: 0,
              outputTokens: 0,
              outcome: 'failed_unbilled',
              httpStatus: null,
              retryAfterSec: null,
            });
            await input.envelopePort.releaseUnused(repairEnvelopeId, input.actor.userId);
            return makeDegraded(preRepairFence.reason, {
              solverDispatched: true,
              criticDispatched: true,
              envelopeId,
              repairEnvelopeId,
              answerRevision: null,
              criticResult: null,
            });
          }
          repairAttempted = true;
          const priorErrors =
            criticResult.parsedReport?.findings
              .filter((f) => f.status !== 'supported' || f.severity !== 'none')
              .map((f) => f.reason) ?? [];
          let repResp: CheckedWorkflowSolverResponse;
          try {
            repResp = await input.solverAdapter.solve({
              attemptId: repLeaf.attemptId,
              mode: 'repair',
              question: input.question,
              priorErrors,
              images: safeOriginalCrops,
              maxOutputTokens: input.estSolverOutputTokens,
            });
          } catch {
            await input.envelopePort.settleLeaf({
              envelopeId: repairEnvelopeId,
              attemptId: repLeaf.attemptId,
              receiptId: null,
              inputTokens: 0,
              outputTokens: 0,
              outcome: 'uncertain',
              httpStatus: 500,
              retryAfterSec: null,
            });
            await input.envelopePort.releaseUnused(repairEnvelopeId, input.actor.userId);
            return makeFenceGuardedDegraded('repair_adapter_exception', {
              solverDispatched: true,
              criticDispatched: true,
              repairAttempted: true,
              quarantinedUncertain: true,
              envelopeId,
              repairEnvelopeId,
              answerRevision: initialRevision,
              criticResult,
            });
          }

          const repSettle = await input.envelopePort.settleLeaf({
            envelopeId: repairEnvelopeId,
            attemptId: repLeaf.attemptId,
            receiptId: repResp.receiptId,
            inputTokens: repResp.inputTokens,
            outputTokens: repResp.outputTokens,
            outcome: repResp.status === 'completed' ? 'settled' : repResp.status,
            httpStatus:
              repResp.httpStatus ??
              (repResp.status === 'completed' ? 200 : repResp.status === 'failed_unbilled' ? 502 : 504),
            retryAfterSec: repResp.retryAfterSec ?? null,
            reportedMicroUsd: repResp.reportedMicroUsd ?? null,
            servedModelRevision: repResp.servedModelRevision ?? null,
            cachedInputTokens: repResp.cachedInputTokens ?? null,
            reasoningOutputTokens: repResp.reasoningOutputTokens ?? null,
          });

          if (repResp.status === 'uncertain') {
            await input.envelopePort.releaseUnused(repairEnvelopeId, input.actor.userId);
            return makeFenceGuardedDegraded('repair_transport_uncertain_quarantined', {
              solverDispatched: true,
              criticDispatched: true,
              repairAttempted: true,
              quarantinedUncertain: true,
              envelopeId,
              repairEnvelopeId,
              answerRevision: initialRevision,
              criticResult,
            });
          }

          if ('error' in repSettle || repSettle.envelopeHaltedOverReserve) {
            await input.envelopePort.releaseUnused(repairEnvelopeId, input.actor.userId);
            return makeFenceGuardedDegraded(
              'error' in repSettle ? `repair_settle_failed:${repSettle.error}` : 'envelope_halted_over_reserve',
              {
                solverDispatched: true,
                criticDispatched: true,
                repairAttempted: true,
                envelopeId,
                repairEnvelopeId,
                answerRevision: initialRevision,
                criticResult,
              },
            );
          }

          if (repResp.status === 'completed' && repResp.blocks && repResp.blocks.length > 0) {
            // Invalidate rev1 completely: brand-new AnswerRevision with new revisionId & answerDigest.
            const repairedRevision = createAnswerRevision({
              revisionId: `${input.actor.idempotencyKey}:rev2_repaired`,
              solverEndpointId: input.solverProfile.endpointId,
              solverModelFamily: input.solverProfile.modelFamily,
              blocks: repResp.blocks,
            });
            const repDraftFit = revalidatePostDraftCriticBudget({
              criticSystemInstructions: input.criticSystemInstructions,
              originalQuestion: input.question,
              mandatoryEvidenceTexts: input.authorizedEvidenceTexts,
              visibleDraftText: repairedRevision.blocks.map((b) => b.content).join('\n\n'),
              visualMediaUnits: input.jointContextPreflight.visualMediaUnits,
              criticOutputHeadroomUnits: input.jointContextPreflight.criticOutputHeadroomUnits,
              criticCapUnits: input.jointContextPreflight.criticCapUnits,
              maxVisualMediaUnits: input.jointContextPreflight.maxVisualMediaUnits,
            });

            if (repDraftFit.ok) {
              const recheckRun = await runLedgerBoundCritic({
                targetEnvelopeId: repairEnvelopeId,
                stageIndex: 1,
                stageName: 'critic_recheck',
                stageIdemKey: `${input.actor.idempotencyKey}:repair:stage1`,
                revision: repairedRevision,
              });
              if (!recheckRun.ok) {
                return makeFenceGuardedDegraded(recheckRun.reason, {
                  solverDispatched: true,
                  criticDispatched: true,
                  repairAttempted: true,
                  repairRechecked: recheckRun.dispatched,
                  quarantinedUncertain: recheckRun.quarantinedUncertain,
                  envelopeId,
                  repairEnvelopeId,
                  answerRevision: repairedRevision,
                  criticResult,
                });
              }
              repairRechecked = true;
              // Replace BOTH revision AND receipts (old rev1 receipts can NEVER pass rev2!).
              finalRevision = repairedRevision;
              finalCriticResult = recheckRun.result;
              finalReceipts = recheckRun.result.receipts;
            }
          }
        }
      }
      await input.envelopePort.releaseUnused(repairEnvelopeId, input.actor.userId);
    }
  }

  // 8. Mandatory fresh Fence 2 (pre-release) + Authoritative Publication Gate on final revision & bound receipts (#9, X-1d1f66bc1c).
  const releaseFence = await resolveFreshFence('pre_release');
  const gate = evaluatePublicationGate({
    snapshot: input.snapshot,
    deliveryFence: releaseFence.fence,
    answerRevision: finalRevision,
    receipts: finalReceipts,
  });

  return {
    status: gate.outcome,
    reason: gate.outcome === 'published_checked' ? 'verified_checked' : gate.reasons.join(',') || 'unverified',
    solverDispatched: true,
    criticDispatched: true,
    repairAttempted,
    repairRechecked,
    quarantinedUncertain: false,
    envelopeId,
    repairEnvelopeId,
    answerRevision: releaseFence.ok ? finalRevision : null,
    criticResult: releaseFence.ok ? finalCriticResult : null,
    gate,
  };
}
