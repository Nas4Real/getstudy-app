import {
  createAnswerRevision,
  evaluatePublicationGate,
  validateDeliveryFenceMatchesSnapshot,
  type AnswerRevision,
  type CheckReceipt,
  type DeliveryFenceState,
  type MultimodalImageAttachment,
  type VisibleAnswerBlock,
} from './publication-gate.ts';
import {
  runIndependentCriticVerification,
  validateCriticIndependence,
  type CoverageCriticAdapter,
  type EndpointIndependenceProfile,
  type RunCriticVerificationResult,
} from './critic-verifier.ts';
import { filterAuthorizedVisionCrops } from './vision-crop-guard.ts';
import {
  createExerciseDagState,
  invalidateDagAssumptionTransitive,
  recordDagPartCheckpoint,
  selectNextRunnableDagPart,
  summarizeExerciseDagPublication,
  type ExerciseDagPlanInput,
  type ExerciseDagState,
} from './long-exercise-dag.ts';
import {
  selectDiverseAdaptivePassages,
  type AdaptiveEvidencePackResult,
  type AdaptiveRetrievalCandidate,
} from './v83-adaptive-retrieval.ts';
import {
  buildProblemSnapshotFromWorkerRun,
  classifyV83VerificationLabel,
  runBoundedScientificChecksForRevision,
  type PseudonymousV83RunInput,
  type PseudonymousV83RunOutcome,
  type ScientificCheckInput,
  type V83BasicSolverResult,
  type V83VerifiedStemDbPort,
  type V83WorkerLoadedRun,
} from './v83-verified-stem.ts';
import {
  assertPseudonymousWorkflowPayload,
  sanitizeOpaqueReasonCode,
} from './v83-durable-workflow.ts';
import type { ScientificSandboxReceipt, ScientificSandboxRequest } from './scientific-tools.ts';
import type { V83VerificationLabel } from './tutor-types.ts';

/**
 * PR B2b — Advanced Durable Verified STEM Orchestrator:
 *   1. Cryptographic Visual Crops (`filterAuthorizedVisionCrops`) forwarded to both
 *      Solver and multimodal V2 Critic so `visual_crop_fidelity` binds to `originalCropDigest`.
 *   2. Adaptive Retrieval (`selectDiverseAdaptivePassages`: query decomposition + up to
 *      10 passages / 18,000 chars + MMR diversity reranking).
 *   3. Bounded Repair (`maxRepairs = 1`): reserves atomic repair+recheck budget envelope FIRST
 *      (with guaranteed release on early/failed exit), invalidates `rev1` completely via
 *      `invalidateAnswerRevision`, re-verifies live Fence 1 immediately before repair Solver,
 *      runs FULL scientific sandbox + FULL independent V2 Critic recheck on `rev2` (zero reuse
 *      of `rev1` receipts!), preserves settled/quarantined financial state across failures/cancels,
 *      and enforces live Fence 2 + live source/gate recheck before publishing `rev2`.
 *   4. Long-Exercise Dependency DAG (`executeV83LongExerciseDag`): bounded multi-part TD/Bac
 *      execution with parent BigInt budget cap, deadline, cancellation hook, per-part retry cap,
 *      transitive invalidation on passed assumptions only, and strict 100%-part `wholeSolutionVerified`.
 */

export const V83_ADVANCED_MAX_REPAIRS = 1 as const;
const MAX_DAG_ATTEMPTS_PER_PART = 3;

export interface V83AdvancedSolverContext {
  readonly run: V83WorkerLoadedRun;
  readonly mode: 'initial' | 'repair';
  readonly evidencePack: AdaptiveEvidencePackResult;
  readonly authorizedCrops: readonly MultimodalImageAttachment[];
  readonly priorErrors: readonly string[];
}

export interface V83AdvancedRunOutcome extends PseudonymousV83RunOutcome {
  readonly repairAttempted: boolean;
  readonly repairRechecked: boolean;
  readonly invalidatedRevisionId: string | null;
  readonly publishedRevisionId: string | null;
  readonly rejectedCropCount: number;
  readonly adaptivePassageCount: number;
}

export async function executeAdvancedV83VerifiedStemRun(args: {
  readonly input: PseudonymousV83RunInput;
  readonly db: V83VerifiedStemDbPort;
  readonly solverProfile: EndpointIndependenceProfile;
  readonly criticProfile: EndpointIndependenceProfile;
  readonly originalCrops?: readonly MultimodalImageAttachment[];
  readonly retrievalCandidates?: readonly AdaptiveRetrievalCandidate[];
  readonly evaluateDeliveryFence: (
    run: V83WorkerLoadedRun,
    phase: 'pre_disclosure' | 'pre_release',
  ) => Promise<DeliveryFenceState>;
  readonly reserveRepairEnvelope?: (ctx: {
    readonly runId: string;
    readonly ownerId: string;
    readonly invalidatedRevisionId: string;
    readonly answerDigest: string;
  }) => Promise<{ readonly reserved: boolean; readonly reason?: string; readonly release?: () => Promise<void> }>;
  readonly runSolver: (ctx: V83AdvancedSolverContext) => Promise<V83BasicSolverResult>;
  readonly criticAdapter: CoverageCriticAdapter;
  readonly runSandbox?: (req: ScientificSandboxRequest) => Promise<ScientificSandboxReceipt>;
}): Promise<V83AdvancedRunOutcome> {
  assertPseudonymousWorkflowPayload(args.input);

  const makeOut = (
    base: PseudonymousV83RunOutcome,
    extra: Partial<Omit<V83AdvancedRunOutcome, keyof PseudonymousV83RunOutcome>> = {},
  ): V83AdvancedRunOutcome => {
    assertPseudonymousWorkflowPayload(base);
    return {
      ...base,
      repairAttempted: false,
      repairRechecked: false,
      invalidatedRevisionId: null,
      publishedRevisionId: null,
      rejectedCropCount: 0,
      adaptivePassageCount: 0,
      ...extra,
    };
  };

  const run = await args.db.loadRunForWorker(args.input.runId, args.input.deploymentEpoch);
  if (!run) {
    return makeOut({
      runId: args.input.runId,
      studentVisibleState: 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: 'run_not_found',
    });
  }
  if (run.studentVisibleState === 'published') {
    return makeOut({
      runId: run.runId,
      studentVisibleState: 'published',
      verificationLabel: null,
      reasonCode: 'already_published',
    });
  }
  if (run.studentVisibleState === 'cancelled' || run.cancelRequestedAt !== null) {
    return makeOut({
      runId: run.runId,
      studentVisibleState: 'cancelled',
      verificationLabel: null,
      reasonCode: 'run_cancelled',
    });
  }
  if (run.gateBlockedReason || !run.sourcesAuthorized || !run.manifest) {
    const reason = sanitizeOpaqueReasonCode(
      run.gateBlockedReason ?? (!run.sourcesAuthorized ? 'source_revoked' : 'manifest_unavailable'),
      'gate_blocked',
    );
    const termState = reason === 'deadline_exceeded' ? 'expired' : 'failed';
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: termState,
      reasonCode: reason,
    });
    return makeOut({
      runId: run.runId,
      studentVisibleState: termState,
      verificationLabel: 'verification_inconclusive',
      reasonCode: reason,
    });
  }

  // 1. Cryptographically validate upright original visual crops against server-owned manifest allowlist ONCE.
  const authorizedCropSet = new Set(run.manifest.authorizedCropDigests);
  const cropFilter = filterAuthorizedVisionCrops(args.originalCrops, authorizedCropSet);
  const safeOriginalCrops = cropFilter.valid;

  // 2. Build adaptive retrieval pack (query decomposition + up to 10 passages / 18,000 chars + MMR diversity).
  const candidatePool: AdaptiveRetrievalCandidate[] =
    args.retrievalCandidates && args.retrievalCandidates.length > 0
      ? [...args.retrievalCandidates]
      : run.manifest.evidenceExcerpts.map((text, idx) => ({
          id: `manifest-exc-${idx}`,
          documentId: run.manifest!.sourceDocuments[0]?.documentId ?? 'manifest',
          pageNumber: idx + 1,
          text,
          baseScore: 1 - idx * 0.05,
        }));
  const evidencePack = selectDiverseAdaptivePassages({
    question: run.manifest.questionText,
    candidates: candidatePool,
    complexStem: true,
  });
  const evidenceText = evidencePack.selected.map((p) => p.text).join('\n\n');

  // 3. Live Fence 1 + Critic/Crop Independence preflight BEFORE any external Solver call.
  const preSolverFence = await args.evaluateDeliveryFence(run, 'pre_disclosure');
  const snapshot = buildProblemSnapshotFromWorkerRun(run, preSolverFence.sessionId);
  if (!snapshot) {
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: 'failed',
      reasonCode: 'invalid_snapshot',
    });
    return makeOut(
      { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: 'invalid_snapshot' },
      { rejectedCropCount: cropFilter.rejectedCount, adaptivePassageCount: evidencePack.selected.length },
    );
  }
  if (!validateDeliveryFenceMatchesSnapshot(snapshot, preSolverFence, run.ownerId).ok) {
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: 'failed',
      reasonCode: 'fence1_solver_blocked',
    });
    return makeOut(
      { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: 'fence1_solver_blocked' },
      { rejectedCropCount: cropFilter.rejectedCount, adaptivePassageCount: evidencePack.selected.length },
    );
  }
  const independence = validateCriticIndependence({
    solver: args.solverProfile,
    critic: args.criticProfile,
    snapshot,
    originalCrops: safeOriginalCrops,
    role: 'V2',
  });
  if (!independence.ok) {
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: 'failed',
      reasonCode: independence.reasonCode,
    });
    return makeOut(
      { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: independence.reasonCode },
      { rejectedCropCount: cropFilter.rejectedCount, adaptivePassageCount: evidencePack.selected.length },
    );
  }

  let cumulativeUncertain = false;
  let hasSettledSpend = false;

  const currentFinancialState = (allowReleased = false): 'settled' | 'uncertain_quarantined' | 'released' => {
    if (cumulativeUncertain) return 'uncertain_quarantined';
    if (hasSettledSpend) return 'settled';
    return allowReleased ? 'released' : 'settled';
  };

  // Persist quarantine even on early cancelled exit (v83_mark_run_terminal preserves 'cancelled' state!).
  const flushQuarantineOnCancel = async (reasonCode: string) => {
    if (cumulativeUncertain) {
      await args.db.markRunTerminal({
        runId: run.runId,
        ownerId: run.ownerId,
        studentVisibleState: 'failed',
        financialState: 'uncertain_quarantined',
        reasonCode,
      });
    }
  };

  // Helper: execute one complete revision cycle (Solver -> Save -> Bounded Sci Checks -> Fence 1 -> Independent V2 Critic -> Save Receipts)
  const executeRevisionCycle = async (cycle: {
    readonly revisionNumber: 1 | 2;
    readonly priorErrors: readonly string[];
  }): Promise<
    | {
        readonly ok: true;
        readonly revision: AnswerRevision;
        readonly sciReceipts: readonly CheckReceipt[];
        readonly sciHasFailed: boolean;
        readonly criticReceipts: readonly CheckReceipt[];
        readonly criticStatus: 'verified_receipts' | 'rejected_independence' | 'inconclusive_fail_closed';
        readonly criticNeedsRepair: boolean;
        readonly criticErrorReasons: readonly string[];
      }
    | { readonly ok: false; readonly terminalOutcome: V83AdvancedRunOutcome }
  > => {
    const mode = cycle.revisionNumber === 1 ? 'initial' : 'repair';

    // Fresh live cancel + gate + Fence 1 check IMMEDIATELY before repair Solver egress!
    if (mode === 'repair') {
      const reloadedPreRepairSolver = await args.db.loadRunForWorker(run.runId, args.input.deploymentEpoch);
      if (!reloadedPreRepairSolver || reloadedPreRepairSolver.cancelRequestedAt || reloadedPreRepairSolver.studentVisibleState === 'cancelled') {
        await flushQuarantineOnCancel('run_cancelled_before_repair');
        return {
          ok: false,
          terminalOutcome: makeOut(
            { runId: run.runId, studentVisibleState: 'cancelled', verificationLabel: null, reasonCode: 'run_cancelled' },
            { repairAttempted: true, rejectedCropCount: cropFilter.rejectedCount, adaptivePassageCount: evidencePack.selected.length },
          ),
        };
      }
      const repairSolverFence = await args.evaluateDeliveryFence(reloadedPreRepairSolver, 'pre_disclosure');
      if (
        reloadedPreRepairSolver.gateBlockedReason ||
        !reloadedPreRepairSolver.sourcesAuthorized ||
        !validateDeliveryFenceMatchesSnapshot(snapshot, repairSolverFence, run.ownerId).ok
      ) {
        const reason = sanitizeOpaqueReasonCode(reloadedPreRepairSolver.gateBlockedReason ?? 'fence1_repair_solver_blocked', 'fence1_repair_solver_blocked');
        const termState = reason === 'deadline_exceeded' ? 'expired' : 'failed';
        await args.db.markRunTerminal({
          runId: run.runId,
          ownerId: run.ownerId,
          studentVisibleState: termState,
          financialState: currentFinancialState(),
          reasonCode: reason,
        });
        return {
          ok: false,
          terminalOutcome: makeOut(
            { runId: run.runId, studentVisibleState: termState, verificationLabel: 'verification_inconclusive', reasonCode: reason },
            { repairAttempted: true, rejectedCropCount: cropFilter.rejectedCount, adaptivePassageCount: evidencePack.selected.length },
          ),
        };
      }
    }

    let solverRes: V83BasicSolverResult;
    try {
      solverRes = await args.runSolver({
        run,
        mode,
        evidencePack,
        authorizedCrops: safeOriginalCrops,
        priorErrors: cycle.priorErrors,
      });
    } catch {
      cumulativeUncertain = true;
      const reason = mode === 'repair' ? 'repair_solver_exception' : 'solver_exception';
      await args.db.markRunTerminal({
        runId: run.runId,
        ownerId: run.ownerId,
        studentVisibleState: 'failed',
        financialState: 'uncertain_quarantined',
        reasonCode: reason,
      });
      return {
        ok: false,
        terminalOutcome: makeOut(
          { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: reason },
          { repairAttempted: mode === 'repair', rejectedCropCount: cropFilter.rejectedCount, adaptivePassageCount: evidencePack.selected.length },
        ),
      };
    }

    if (solverRes.financialState === 'uncertain_quarantined') cumulativeUncertain = true;
    if (solverRes.financialState === 'settled') hasSettledSpend = true;

    if (!solverRes.ok || !solverRes.blocks || solverRes.blocks.length === 0) {
      const reason = sanitizeOpaqueReasonCode(solverRes.reasonCode, mode === 'repair' ? 'repair_solver_failed' : 'solver_failed');
      await args.db.markRunTerminal({
        runId: run.runId,
        ownerId: run.ownerId,
        studentVisibleState: 'failed',
        financialState: currentFinancialState(true),
        reasonCode: reason,
      });
      return {
        ok: false,
        terminalOutcome: makeOut(
          { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: reason },
          {
            repairAttempted: mode === 'repair',
            rejectedCropCount: cropFilter.rejectedCount,
            adaptivePassageCount: evidencePack.selected.length,
          },
        ),
      };
    }

    const tempRev = createAnswerRevision({
      revisionId: `${run.runId}:rev${cycle.revisionNumber}`,
      solverEndpointId: args.solverProfile.endpointId,
      solverModelFamily: args.solverProfile.modelFamily,
      blocks: solverRes.blocks as readonly VisibleAnswerBlock[],
    });

    const savedRev = await args.db.saveAnswerRevision({
      runId: run.runId,
      ownerId: run.ownerId,
      revisionNumber: cycle.revisionNumber,
      solverEndpointId: args.solverProfile.endpointId,
      solverModelFamily: args.solverProfile.modelFamily,
      answerDigest: tempRev.answerDigest,
      blocks: tempRev.blocks,
      blockDigests: tempRev.blockDigests,
      financialState: currentFinancialState(),
    });
    if (!savedRev.ok || !savedRev.revisionId) {
      await args.db.markRunTerminal({
        runId: run.runId,
        ownerId: run.ownerId,
        studentVisibleState: 'failed',
        financialState: currentFinancialState(),
        reasonCode: 'revision_persist_failed',
      });
      return {
        ok: false,
        terminalOutcome: makeOut(
          { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: 'revision_persist_failed' },
          {
            repairAttempted: mode === 'repair',
            rejectedCropCount: cropFilter.rejectedCount,
            adaptivePassageCount: evidencePack.selected.length,
          },
        ),
      };
    }
    if (savedRev.cancelled) {
      await flushQuarantineOnCancel('run_cancelled_after_revision');
      return {
        ok: false,
        terminalOutcome: makeOut(
          { runId: run.runId, studentVisibleState: 'cancelled', verificationLabel: null, reasonCode: 'run_cancelled' },
          {
            repairAttempted: mode === 'repair',
            rejectedCropCount: cropFilter.rejectedCount,
            adaptivePassageCount: evidencePack.selected.length,
          },
        ),
      };
    }

    const revision: AnswerRevision = { ...tempRev, revisionId: savedRev.revisionId };

    // Bounded scientific checks bound strictly to THIS revision's answerDigest.
    const sciChecks = await runBoundedScientificChecksForRevision({
      runId: mode === 'repair' ? `${run.runId}:r1` : run.runId,
      snapshot,
      revision,
      checks: (solverRes.scientificChecks ?? []) as readonly ScientificCheckInput[],
      runSandbox: args.runSandbox,
    });
    if (sciChecks.receipts.length > 0) {
      const sciSave = await args.db.recordCheckReceipts({
        runId: run.runId,
        revisionId: revision.revisionId,
        ownerId: run.ownerId,
        stageName: 'scientific_checks',
        receipts: sciChecks.receipts,
      });
      if (!sciSave.ok) {
        await args.db.markRunTerminal({
          runId: run.runId,
          ownerId: run.ownerId,
          studentVisibleState: 'failed',
          financialState: currentFinancialState(),
          reasonCode: 'scientific_receipt_persist_failed',
        });
        return {
          ok: false,
          terminalOutcome: makeOut(
            { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: 'scientific_receipt_persist_failed' },
            {
              repairAttempted: mode === 'repair',
              rejectedCropCount: cropFilter.rejectedCount,
              adaptivePassageCount: evidencePack.selected.length,
            },
          ),
        };
      }
    }

    // Live Fence 1 BEFORE Independent V2 Critic dispatch!
    const reloaded = await args.db.loadRunForWorker(run.runId, args.input.deploymentEpoch);
    if (!reloaded || reloaded.cancelRequestedAt || reloaded.studentVisibleState === 'cancelled') {
      await flushQuarantineOnCancel('run_cancelled_before_critic');
      return {
        ok: false,
        terminalOutcome: makeOut(
          { runId: run.runId, studentVisibleState: 'cancelled', verificationLabel: null, reasonCode: 'run_cancelled' },
          {
            repairAttempted: mode === 'repair',
            rejectedCropCount: cropFilter.rejectedCount,
            adaptivePassageCount: evidencePack.selected.length,
          },
        ),
      };
    }
    if (reloaded.gateBlockedReason || !reloaded.sourcesAuthorized) {
      const reason = sanitizeOpaqueReasonCode(reloaded.gateBlockedReason ?? 'source_revoked', 'fence1_critic_blocked');
      const termState = reason === 'deadline_exceeded' ? 'expired' : 'failed';
      await args.db.markRunTerminal({
        runId: run.runId,
        ownerId: run.ownerId,
        studentVisibleState: termState,
        financialState: currentFinancialState(),
        reasonCode: reason,
      });
      return {
        ok: false,
        terminalOutcome: makeOut(
          { runId: run.runId, studentVisibleState: termState, verificationLabel: 'verification_inconclusive', reasonCode: reason },
          {
            repairAttempted: mode === 'repair',
            rejectedCropCount: cropFilter.rejectedCount,
            adaptivePassageCount: evidencePack.selected.length,
          },
        ),
      };
    }
    const preCriticFence = await args.evaluateDeliveryFence(reloaded, 'pre_disclosure');
    if (!validateDeliveryFenceMatchesSnapshot(snapshot, preCriticFence, run.ownerId).ok) {
      await args.db.markRunTerminal({
        runId: run.runId,
        ownerId: run.ownerId,
        studentVisibleState: 'failed',
        financialState: currentFinancialState(),
        reasonCode: 'fence1_critic_blocked',
      });
      return {
        ok: false,
        terminalOutcome: makeOut(
          { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: 'fence1_critic_blocked' },
          {
            repairAttempted: mode === 'repair',
            rejectedCropCount: cropFilter.rejectedCount,
            adaptivePassageCount: evidencePack.selected.length,
          },
        ),
      };
    }

    let criticRes: RunCriticVerificationResult;
    try {
      criticRes = await runIndependentCriticVerification({
        snapshot,
        answerRevision: revision,
        solverProfile: args.solverProfile,
        criticProfile: args.criticProfile,
        question: run.manifest!.questionText,
        authorizedEvidenceText: evidenceText,
        v1ToolReceiptsSummary: sciChecks.receipts.map((r) => `${r.scope}:${r.outcome}`).join(',') || 'none',
        originalCrops: safeOriginalCrops,
        role: 'V2',
        adapter: args.criticAdapter,
        allowStarvationRetry: false,
      });
    } catch {
      cumulativeUncertain = true;
      const reason = mode === 'repair' ? 'repair_critic_exception' : 'critic_exception';
      await args.db.markRunTerminal({
        runId: run.runId,
        ownerId: run.ownerId,
        studentVisibleState: 'failed',
        financialState: 'uncertain_quarantined',
        reasonCode: reason,
      });
      return {
        ok: false,
        terminalOutcome: makeOut(
          { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: reason },
          { repairAttempted: mode === 'repair', rejectedCropCount: cropFilter.rejectedCount, adaptivePassageCount: evidencePack.selected.length },
        ),
      };
    }

    if (criticRes.telemetry?.ledgerOutcome === 'uncertain') cumulativeUncertain = true;
    if (criticRes.telemetry?.ledgerOutcome === 'settled') hasSettledSpend = true;

    if (criticRes.receipts.length > 0) {
      const criticSave = await args.db.recordCheckReceipts({
        runId: run.runId,
        revisionId: revision.revisionId,
        ownerId: run.ownerId,
        stageName: mode === 'repair' ? 'repair_critic' : 'critic',
        receipts: criticRes.receipts,
        financialState: currentFinancialState(),
      });
      if (!criticSave.ok) {
        await args.db.markRunTerminal({
          runId: run.runId,
          ownerId: run.ownerId,
          studentVisibleState: 'failed',
          financialState: currentFinancialState(),
          reasonCode: 'critic_receipt_persist_failed',
        });
        return {
          ok: false,
          terminalOutcome: makeOut(
            { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: 'critic_receipt_persist_failed' },
            {
              repairAttempted: mode === 'repair',
              rejectedCropCount: cropFilter.rejectedCount,
              adaptivePassageCount: evidencePack.selected.length,
            },
          ),
        };
      }
    }

    const criticErrorReasons =
      criticRes.parsedReport?.findings
        .filter((f) => f.status !== 'supported' || f.severity !== 'none')
        .map((f) => f.reason) ?? [];

    return {
      ok: true,
      revision,
      sciReceipts: sciChecks.receipts,
      sciHasFailed: sciChecks.hasFailed,
      criticReceipts: criticRes.receipts,
      criticStatus: criticRes.status,
      criticNeedsRepair: criticRes.needsRepair || sciChecks.hasFailed,
      criticErrorReasons,
    };
  };

  // Initial cycle (rev1)
  const rev1Cycle = await executeRevisionCycle({ revisionNumber: 1, priorErrors: [] });
  if (!rev1Cycle.ok) return rev1Cycle.terminalOutcome;

  let activeCycle = rev1Cycle;
  let repairAttempted = false;
  let repairRechecked = false;
  let repairEnvelopeDenied = false;
  let invalidatedRevisionId: string | null = null;

  // Bounded 1-shot repair (maxRepairs = 1):
  // Reserve atomic repair+recheck envelope FIRST -> invalidate rev1 completely -> solve rev2 -> FULL recheck!
  if (run.maxRepairs === V83_ADVANCED_MAX_REPAIRS && rev1Cycle.criticNeedsRepair) {
    const reloadedPreRepair = await args.db.loadRunForWorker(run.runId, args.input.deploymentEpoch);
    if (!reloadedPreRepair || reloadedPreRepair.cancelRequestedAt || reloadedPreRepair.studentVisibleState === 'cancelled') {
      await flushQuarantineOnCancel('run_cancelled_before_repair_gate');
      return makeOut(
        { runId: run.runId, studentVisibleState: 'cancelled', verificationLabel: null, reasonCode: 'run_cancelled' },
        { rejectedCropCount: cropFilter.rejectedCount, adaptivePassageCount: evidencePack.selected.length },
      );
    }
    const preRepairFence = await args.evaluateDeliveryFence(reloadedPreRepair, 'pre_disclosure');
    if (
      reloadedPreRepair.gateBlockedReason ||
      !reloadedPreRepair.sourcesAuthorized ||
      !validateDeliveryFenceMatchesSnapshot(snapshot, preRepairFence, run.ownerId).ok
    ) {
      const reason = sanitizeOpaqueReasonCode(
        reloadedPreRepair.gateBlockedReason ?? (!reloadedPreRepair.sourcesAuthorized ? 'source_revoked' : 'fence1_repair_blocked'),
        'fence1_repair_blocked',
      );
      const termState = reason === 'deadline_exceeded' ? 'expired' : 'failed';
      await args.db.markRunTerminal({
        runId: run.runId,
        ownerId: run.ownerId,
        studentVisibleState: termState,
        financialState: currentFinancialState(),
        reasonCode: reason,
      });
      return makeOut(
        { runId: run.runId, studentVisibleState: termState, verificationLabel: 'verification_inconclusive', reasonCode: reason },
        { rejectedCropCount: cropFilter.rejectedCount, adaptivePassageCount: evidencePack.selected.length },
      );
    }

    const envRes = args.reserveRepairEnvelope
      ? await args.reserveRepairEnvelope({
          runId: run.runId,
          ownerId: run.ownerId,
          invalidatedRevisionId: rev1Cycle.revision.revisionId,
          answerDigest: rev1Cycle.revision.answerDigest,
        })
      : { reserved: false, reason: 'repair_envelope_port_required' };

    if (!envRes.reserved) {
      repairEnvelopeDenied = true;
    } else {
      let repairCompleted = false;
      try {
        // Strictly invalidate rev1 BEFORE dispatching repair solver (rev1 can never be published!)
        if (!args.db.invalidateAnswerRevision) {
          await args.db.markRunTerminal({
            runId: run.runId,
            ownerId: run.ownerId,
            studentVisibleState: 'failed',
            financialState: currentFinancialState(),
            reasonCode: 'revision_invalidation_port_missing',
          });
          return makeOut(
            { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: 'revision_invalidation_port_missing' },
            { rejectedCropCount: cropFilter.rejectedCount, adaptivePassageCount: evidencePack.selected.length },
          );
        }
        const inv = await args.db.invalidateAnswerRevision({
          runId: run.runId,
          ownerId: run.ownerId,
          revisionId: rev1Cycle.revision.revisionId,
          reasonCode: 'superseded_by_repair',
        });
        if (!inv.invalidated) {
          if (inv.error === 'run_cancelled') {
            await flushQuarantineOnCancel('run_cancelled_during_invalidation');
            return makeOut(
              { runId: run.runId, studentVisibleState: 'cancelled', verificationLabel: null, reasonCode: 'run_cancelled' },
              { rejectedCropCount: cropFilter.rejectedCount, adaptivePassageCount: evidencePack.selected.length },
            );
          }
          const invReason = sanitizeOpaqueReasonCode(inv.error, 'revision_invalidation_failed');
          await args.db.markRunTerminal({
            runId: run.runId,
            ownerId: run.ownerId,
            studentVisibleState: 'failed',
            financialState: currentFinancialState(),
            reasonCode: invReason,
          });
          return makeOut(
            { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: invReason },
            { rejectedCropCount: cropFilter.rejectedCount, adaptivePassageCount: evidencePack.selected.length },
          );
        }

        invalidatedRevisionId = rev1Cycle.revision.revisionId;
        repairAttempted = true;

        const rev2Cycle = await executeRevisionCycle({
          revisionNumber: 2,
          priorErrors:
            rev1Cycle.criticErrorReasons.length > 0
              ? rev1Cycle.criticErrorReasons
              : ['Fix all scientific domain and proof errors from revision 1.'],
        });
        if (!rev2Cycle.ok) {
          return {
            ...rev2Cycle.terminalOutcome,
            repairAttempted: true,
            invalidatedRevisionId,
          };
        }
        activeCycle = rev2Cycle;
        repairRechecked = true;
        repairCompleted = true;
      } finally {
        if (!repairCompleted && envRes.release) {
          try {
            await envRes.release();
          } catch {
            // Best-effort release of unused repair budget hold
          }
        }
      }
    }
  }

  // Final Live Gate + Live Fence 2 + Publication Gate strictly on activeCycle (NEVER mixing rev1 receipts into rev2!).
  const reloadedBeforePublish = await args.db.loadRunForWorker(run.runId, args.input.deploymentEpoch);
  if (!reloadedBeforePublish || reloadedBeforePublish.cancelRequestedAt || reloadedBeforePublish.studentVisibleState === 'cancelled') {
    await flushQuarantineOnCancel('run_cancelled_before_publish');
    return makeOut(
      { runId: run.runId, studentVisibleState: 'cancelled', verificationLabel: null, reasonCode: 'run_cancelled' },
      {
        repairAttempted,
        repairRechecked,
        invalidatedRevisionId,
        rejectedCropCount: cropFilter.rejectedCount,
        adaptivePassageCount: evidencePack.selected.length,
      },
    );
  }
  if (reloadedBeforePublish.gateBlockedReason || !reloadedBeforePublish.sourcesAuthorized) {
    const reason = sanitizeOpaqueReasonCode(
      reloadedBeforePublish.gateBlockedReason ?? 'source_revoked_before_publish',
      'publish_gate_blocked',
    );
    const termState = reason === 'deadline_exceeded' ? 'expired' : 'failed';
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: termState,
      financialState: currentFinancialState(),
      reasonCode: reason,
    });
    return makeOut(
      { runId: run.runId, studentVisibleState: termState, verificationLabel: 'verification_inconclusive', reasonCode: reason },
      {
        repairAttempted,
        repairRechecked,
        invalidatedRevisionId,
        rejectedCropCount: cropFilter.rejectedCount,
        adaptivePassageCount: evidencePack.selected.length,
      },
    );
  }

  const preReleaseFence = await args.evaluateDeliveryFence(reloadedBeforePublish, 'pre_release');
  if (!validateDeliveryFenceMatchesSnapshot(snapshot, preReleaseFence, run.ownerId).ok) {
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: 'failed',
      financialState: currentFinancialState(),
      reasonCode: 'fence2_publish_blocked',
    });
    return makeOut(
      { runId: run.runId, studentVisibleState: 'failed', verificationLabel: 'verification_inconclusive', reasonCode: 'fence2_publish_blocked' },
      {
        repairAttempted,
        repairRechecked,
        invalidatedRevisionId,
        rejectedCropCount: cropFilter.rejectedCount,
        adaptivePassageCount: evidencePack.selected.length,
      },
    );
  }

  const activeReceipts: CheckReceipt[] = [...activeCycle.sciReceipts, ...activeCycle.criticReceipts];
  const gate = evaluatePublicationGate({
    snapshot,
    deliveryFence: preReleaseFence,
    answerRevision: activeCycle.revision,
    receipts: activeReceipts,
  });

  const hasAnyFailedCheck =
    activeCycle.sciHasFailed || activeCycle.criticReceipts.some((r) => r.outcome === 'fail');
  const verificationLabel = classifyV83VerificationLabel({
    gate,
    hasCourseEvidence: evidencePack.selected.length > 0,
    hasAnyScientificCheck: activeCycle.sciReceipts.length > 0,
    hasAnyFailedCheck,
    criticRejectedOrFailed: activeCycle.criticStatus !== 'verified_receipts',
  });

  const pubRes = await args.db.publishRun({
    runId: run.runId,
    ownerId: run.ownerId,
    revisionId: activeCycle.revision.revisionId,
    verificationLabel,
    deploymentEpoch: args.input.deploymentEpoch,
    financialState: currentFinancialState(),
  });

  if (!pubRes.published) {
    const reason = sanitizeOpaqueReasonCode(pubRes.reason ?? pubRes.error, 'publish_blocked');
    const state =
      reason === 'run_cancelled' ? 'cancelled' : reason === 'deadline_exceeded' ? 'expired' : 'failed';
    if (state === 'cancelled') {
      await flushQuarantineOnCancel('run_cancelled_at_publish');
    }
    return makeOut(
      {
        runId: run.runId,
        studentVisibleState: state,
        verificationLabel: state === 'cancelled' ? null : 'verification_inconclusive',
        reasonCode: reason,
      },
      {
        repairAttempted,
        repairRechecked,
        invalidatedRevisionId,
        rejectedCropCount: cropFilter.rejectedCount,
        adaptivePassageCount: evidencePack.selected.length,
      },
    );
  }

  const publishedReasonCode = repairRechecked
    ? verificationLabel === 'independently_checked'
      ? 'published_after_repair_recheck'
      : 'published_inconclusive_after_repair'
    : repairEnvelopeDenied
      ? 'published_inconclusive_repair_denied'
      : 'published_ok';

  return makeOut(
    {
      runId: run.runId,
      studentVisibleState: 'published',
      verificationLabel,
      reasonCode: publishedReasonCode,
    },
    {
      repairAttempted,
      repairRechecked,
      invalidatedRevisionId,
      publishedRevisionId: activeCycle.revision.revisionId,
      rejectedCropCount: cropFilter.rejectedCount,
      adaptivePassageCount: evidencePack.selected.length,
    },
  );
}

// ============================================================================
// Long-Exercise Dependency DAG Orchestrator (wraps src/lib/ai/long-exercise-dag.ts)
// ============================================================================

export interface ExecuteV83LongExerciseDagResult {
  readonly ok: boolean;
  readonly reasonCode: string;
  readonly state: ExerciseDagState | null;
  readonly wholeSolutionVerified: boolean;
  readonly verificationLabel: V83VerificationLabel;
  readonly invalidatedPartIds: readonly string[];
}

export async function executeV83LongExerciseDag(args: {
  readonly plan: ExerciseDagPlanInput;
  readonly executePart: (partId: string, state: ExerciseDagState) => Promise<{
    readonly outcome: 'checked_passed' | 'failed';
    readonly v2ReceiptDigest: string | null;
    readonly billedMicroUsd: bigint;
    readonly updatedAssumptionHash?: string;
    readonly elapsedMs: number;
  }>;
  readonly isCancelled?: () => Promise<boolean> | boolean;
  readonly maxIterations?: number;
}): Promise<ExecuteV83LongExerciseDagResult> {
  const created = createExerciseDagState(args.plan);
  if (!created.ok) {
    return {
      ok: false,
      reasonCode: created.reasonCode,
      state: null,
      wholeSolutionVerified: false,
      verificationLabel: 'verification_inconclusive',
      invalidatedPartIds: [],
    };
  }

  let state = created.state;
  const rawMaxIter = args.maxIterations;
  const maxIter =
    typeof rawMaxIter === 'number' && Number.isSafeInteger(rawMaxIter) && rawMaxIter >= 1
      ? Math.min(rawMaxIter, 64)
      : Math.max(1, Math.min(args.plan.parts.length * 3, 64));
  let elapsedMs = 0;
  const allInvalidated: string[] = [];
  let stopReason = 'max_iterations_exceeded';

  for (let iter = 0; iter < maxIter; iter += 1) {
    if (args.isCancelled && (await args.isCancelled())) {
      state = { ...state, cancelled: true };
      stopReason = 'job_cancelled';
      break;
    }

    const next = selectNextRunnableDagPart(state, elapsedMs);
    if (!next.partId) {
      stopReason = next.reasonCode;
      break;
    }

    const currentPart = state.parts[next.partId];
    if (currentPart && currentPart.attemptCount >= MAX_DAG_ATTEMPTS_PER_PART) {
      stopReason = 'part_attempt_limit_exceeded';
      break;
    }

    const partRes = await args.executePart(next.partId, state);
    elapsedMs = Math.max(elapsedMs, partRes.elapsedMs);

    const cp = recordDagPartCheckpoint(state, {
      partId: next.partId,
      outcome: partRes.outcome,
      v2ReceiptDigest: partRes.v2ReceiptDigest,
      billedMicroUsd: partRes.billedMicroUsd,
    });
    if (!cp.ok) {
      stopReason = cp.reasonCode;
      break;
    }
    state = cp.state;

    // Only apply transitive assumption invalidation on PASSED parts (never reset a failed part into an infinite loop!).
    if (partRes.outcome === 'checked_passed' && partRes.updatedAssumptionHash) {
      const inv = invalidateDagAssumptionTransitive(state, next.partId, partRes.updatedAssumptionHash);
      if (inv.invalidatedPartIds.length > 0) {
        allInvalidated.push(...inv.invalidatedPartIds);
        state = inv.state;
      }
    }
  }

  const summary = summarizeExerciseDagPublication(state);
  const verificationLabel: V83VerificationLabel = summary.wholeSolutionVerified
    ? 'independently_checked'
    : !state.cancelled &&
        stopReason !== 'missing_valid_v2_receipt_digest' &&
        summary.checkedPassedPartIds.length > 0 &&
        summary.failedPartIds.length === 0
      ? 'partially_checked'
      : 'verification_inconclusive';

  return {
    ok: summary.wholeSolutionVerified,
    reasonCode: summary.wholeSolutionVerified ? 'dag_all_parts_verified' : stopReason,
    state,
    wholeSolutionVerified: summary.wholeSolutionVerified,
    verificationLabel,
    invalidatedPartIds: allInvalidated,
  };
}
