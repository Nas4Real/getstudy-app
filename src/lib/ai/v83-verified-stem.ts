import { createHash } from 'node:crypto';
import type { ServiceRoleRpcClient } from './runtime-ledger.ts';
import {
  createAnswerRevision,
  evaluatePublicationGate,
  validateDeliveryFenceMatchesSnapshot,
  type AnswerRevision,
  type CheckReceipt,
  type DeliveryFenceState,
  type ObligationSpec,
  type ProblemSnapshot,
  type PublicationGateResult,
  type VisibleAnswerBlock,
} from './publication-gate.ts';
import {
  runIndependentCriticVerification,
  validateCriticIndependence,
  type CoverageCriticAdapter,
  type EndpointIndependenceProfile,
} from './critic-verifier.ts';
import {
  runRemoteScientificSandbox,
  type ScientificSandboxKind,
  type ScientificSandboxReceipt,
  type ScientificSandboxRequest,
} from './scientific-tools.ts';
import {
  assertPseudonymousWorkflowPayload,
  sanitizeOpaqueReasonCode,
  type PseudonymousWorkflowStageInput,
} from './v83-durable-workflow.ts';
import type { V83VerificationLabel } from './tutor-types.ts';

/**
 * PR B2a — Basic Durable Verified STEM Orchestrator
 * (1 Solver + Bounded Scientific Sandbox Checks + 1 Independent V2 Critic, maxRepairs = 0).
 *
 * Security & Correctness Invariants:
 *   1. Pseudonymous Workflow boundary: ONLY `{ runId, deploymentEpoch }` crosses Workflow I/O.
 *   2. Live Fence 1 (`pre_disclosure`) enforced immediately before BOTH Solver and Critic.
 *   3. Live Fence 2 (`pre_release`) enforced immediately before atomic DB publication.
 *   4. Every scientific check is contract-bound to `(problemDigest, answerRevisionDigest, originalProblemRef)`.
 *   5. Strictly maps verified outcomes to the 4 honest Master Plan v2.1 labels — NEVER overclaims.
 *   6. `maxRepairs = 0` strictly enforced in PR B2a (bounded repair arrives in PR B2b).
 */

export const V83_BASIC_MAX_REPAIRS = 0 as const;
export const V83_MAX_SCIENTIFIC_CHECKS_PER_RUN = 4;

export interface PseudonymousV83RunInput {
  readonly runId: string;
  readonly deploymentEpoch: number;
}

export interface PseudonymousV83RunOutcome {
  readonly runId: string;
  readonly studentVisibleState: 'published' | 'cancelled' | 'failed' | 'expired';
  readonly verificationLabel: V83VerificationLabel | null;
  readonly reasonCode: string;
}

export interface V83SourceDocumentRef {
  readonly documentId: string;
  readonly sourceVersion: string;
}

export interface V83WorkerLoadedRun {
  readonly runId: string;
  readonly ownerId: string;
  readonly conversationId: string;
  readonly environment: 'local' | 'staging' | 'production';
  readonly studentVisibleState: string;
  readonly financialState: string;
  readonly maxRepairs: number;
  readonly deploymentEpoch: number;
  readonly deadlineUtc: string;
  readonly cancelRequestedAt: string | null;
  readonly gateBlockedReason: string | null;
  readonly sourcesAuthorized: boolean;
  readonly manifest: {
    readonly questionText: string;
    readonly questionDigest: string;
    readonly sourceDocuments: readonly V83SourceDocumentRef[];
    readonly requiredObligations: readonly ObligationSpec[];
    readonly authorizedCropDigests: readonly string[];
    readonly evidenceExcerpts: readonly string[];
    readonly representationDigest: string;
    readonly assumptionRevision: string;
    readonly memoryEpoch: string;
    readonly policyEpoch: string;
    readonly permissionEpoch: string;
    readonly leaseEpoch: string;
  } | null;
  readonly latestRevision: {
    readonly revisionId: string;
    readonly revisionNumber: number;
    readonly solverEndpointId: string;
    readonly solverModelFamily: string;
    readonly answerDigest: string;
    readonly blocks: readonly VisibleAnswerBlock[];
    readonly blockDigests: Readonly<Record<string, string>>;
  } | null;
  readonly receipts: readonly CheckReceipt[];
}

export interface ScientificCheckInput {
  readonly kind: ScientificSandboxKind;
  readonly [key: string]: unknown;
}

export interface V83BasicSolverResult {
  readonly ok: boolean;
  readonly financialState: 'settled' | 'failed_unbilled' | 'uncertain_quarantined';
  readonly blocks?: readonly VisibleAnswerBlock[];
  readonly scientificChecks?: readonly ScientificCheckInput[];
  readonly reasonCode?: string;
}

export interface V83VerifiedStemDbPort {
  loadRunForWorker(runId: string, deploymentEpoch: number): Promise<V83WorkerLoadedRun | null>;
  saveAnswerRevision(args: {
    readonly runId: string;
    readonly ownerId: string;
    readonly revisionNumber: 1 | 2;
    readonly solverEndpointId: string;
    readonly solverModelFamily: string;
    readonly answerDigest: string;
    readonly blocks: readonly VisibleAnswerBlock[];
    readonly blockDigests: Readonly<Record<string, string>>;
    readonly financialState: 'settled' | 'uncertain_quarantined' | 'released';
  }): Promise<{ readonly ok: boolean; readonly revisionId?: string; readonly cancelled?: boolean; readonly error?: string }>;
  recordCheckReceipts(args: {
    readonly runId: string;
    readonly revisionId: string;
    readonly ownerId: string;
    readonly stageName: 'scientific_checks' | 'critic' | 'repair_critic';
    readonly receipts: readonly CheckReceipt[];
    readonly financialState?: 'settled' | 'uncertain_quarantined' | 'released';
  }): Promise<{ readonly ok: boolean; readonly recorded?: number; readonly error?: string }>;
  publishRun(args: {
    readonly runId: string;
    readonly ownerId: string;
    readonly revisionId: string;
    readonly verificationLabel: V83VerificationLabel;
    readonly deploymentEpoch: number;
    readonly financialState?: 'settled' | 'uncertain_quarantined' | 'released';
  }): Promise<{ readonly published: boolean; readonly idempotent?: boolean; readonly reason?: string; readonly error?: string }>;
  markRunTerminal(args: {
    readonly runId: string;
    readonly ownerId: string;
    readonly studentVisibleState: 'failed' | 'expired';
    readonly financialState?: 'idle' | 'reserved' | 'settled' | 'uncertain_quarantined' | 'released';
    readonly reasonCode: string;
  }): Promise<{ readonly ok: boolean; readonly preservedState?: string; readonly error?: string }>;
  invalidateAnswerRevision?(args: {
    readonly runId: string;
    readonly ownerId: string;
    readonly revisionId: string;
    readonly reasonCode?: string;
  }): Promise<{ readonly invalidated: boolean; readonly idempotent?: boolean; readonly error?: string }>;
  setManifestCropDigests?(args: {
    readonly runId: string;
    readonly ownerId: string;
    readonly authorizedCropDigests: readonly string[];
  }): Promise<{ readonly ok: boolean; readonly count?: number; readonly error?: string }>;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function asObj(data: unknown): Record<string, unknown> | null {
  return data && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : null;
}

/**
 * Classifies a completed V8.3 run strictly into the 4 honest Master Plan v2.1 labels:
 *   - `independently_checked`: PublicationGate === `published_checked` (live Fence 2 + independent V2 critic + full critical coverage)
 *   - `partially_checked`: PublicationGate === `draft_scoped_only` (bounded V1 scientific checks passed; V2 critic incomplete)
 *   - `course_grounded_answer`: Course excerpts grounded the answer with zero automated STEM checks passed/failed
 *   - `verification_inconclusive`: Any failed check, blocked/stale fence, revocation, or inconclusive critic
 */
export function classifyV83VerificationLabel(args: {
  readonly gate: PublicationGateResult;
  readonly hasCourseEvidence: boolean;
  readonly hasAnyScientificCheck: boolean;
  readonly hasAnyFailedCheck: boolean;
  readonly criticRejectedOrFailed?: boolean;
}): V83VerificationLabel {
  if (
    args.gate.allowedForCheckedPublication &&
    args.gate.outcome === 'published_checked' &&
    !args.hasAnyFailedCheck &&
    !args.criticRejectedOrFailed
  ) {
    return 'independently_checked';
  }
  if (args.gate.outcome === 'draft_scoped_only' && !args.hasAnyFailedCheck) {
    return 'partially_checked';
  }
  if (
    !args.hasAnyFailedCheck &&
    !args.hasAnyScientificCheck &&
    !args.criticRejectedOrFailed &&
    args.hasCourseEvidence &&
    args.gate.reasons.every((r) =>
      r.startsWith('missing_required_scope:') ||
      r.startsWith('unchecked_answer_block:') ||
      r === 'missing_independent_checker_receipt',
    )
  ) {
    return 'course_grounded_answer';
  }
  return 'verification_inconclusive';
}

export function buildProblemSnapshotFromWorkerRun(
  run: V83WorkerLoadedRun,
  sessionId: string,
): ProblemSnapshot | null {
  if (!run.manifest) return null;
  const sourceVersion =
    run.manifest.sourceDocuments.length > 0
      ? run.manifest.sourceDocuments.map((d) => `${d.documentId}:${d.sourceVersion}`).join(',')
      : 'no_source';
  const obligations: ObligationSpec[] =
    run.manifest.requiredObligations.length > 0
      ? [...run.manifest.requiredObligations]
      : [
          {
            id: 'ob_main_correctness',
            kind: 'proof_step',
            critical: true,
            requiredScopes: ['semantic_coverage_v2'],
          },
        ];
  return {
    ownerId: run.ownerId,
    sessionId,
    questionDigest: run.manifest.questionDigest,
    sourceVersion,
    representationDigest: run.manifest.representationDigest,
    assumptionRevision: run.manifest.assumptionRevision,
    memoryEpoch: run.manifest.memoryEpoch,
    policyEpoch: run.manifest.policyEpoch,
    permissionEpoch: run.manifest.permissionEpoch,
    leaseEpoch: run.manifest.leaseEpoch,
    requiredEvidenceGroups: run.manifest.sourceDocuments.map((d) => d.documentId),
    requiredObligations: obligations,
    authorizedOriginalCropDigests: run.manifest.authorizedCropDigests,
  };
}

/**
 * Executes up to 4 bounded scientific sandbox checks bound cryptographically to
 * `(problemDigest, answerRevisionDigest, originalProblemRef)` and projects them into
 * immutable V1 `CheckReceipt[]`.
 */
export async function runBoundedScientificChecksForRevision(args: {
  readonly runId: string;
  readonly snapshot: ProblemSnapshot;
  readonly revision: AnswerRevision;
  readonly checks: readonly ScientificCheckInput[];
  readonly runSandbox?: (req: ScientificSandboxRequest) => Promise<ScientificSandboxReceipt>;
}): Promise<{ readonly receipts: readonly CheckReceipt[]; readonly hasFailed: boolean }> {
  const runner = args.runSandbox ?? ((req) => runRemoteScientificSandbox(req));
  const bounded = args.checks.slice(0, V83_MAX_SCIENTIFIC_CHECKS_PER_RUN);
  const firstBlock = args.revision.blocks[0];
  if (!firstBlock || bounded.length === 0) {
    return { receipts: [], hasFailed: false };
  }

  const primaryObligationId = args.snapshot.requiredObligations[0]?.id ?? 'ob_main_correctness';
  const receipts: CheckReceipt[] = [];
  let hasFailed = false;

  for (let i = 0; i < bounded.length; i += 1) {
    const checkSpec = bounded[i];
    const boundReq: ScientificSandboxRequest = {
      ...checkSpec,
      problemDigest: args.snapshot.questionDigest,
      answerRevisionDigest: args.revision.answerDigest,
      originalProblemRef: `v83:${args.runId}:chk${i}`,
    };
    const sandboxRes = await runner(boundReq);
    const outcome =
      sandboxRes.status === 'passed'
        ? 'pass'
        : sandboxRes.status === 'failed'
          ? 'fail'
          : 'inconclusive';
    if (outcome === 'fail') hasFailed = true;

    const scope =
      checkSpec.kind === 'domain_roots_check' || checkSpec.kind === 'ode_ic_check'
        ? 'domain_ic_v1'
        : 'arithmetic_v1';

    receipts.push({
      receiptId: `v1-${sha256Hex(`${args.runId}:${args.revision.revisionId}:${i}:${checkSpec.kind}`).slice(0, 16)}`,
      role: 'V1',
      checkerRevision: `sci-sandbox:${sandboxRes.toolVersions.sympy ?? 'unknown'}`,
      checkerEndpointId: 'sci-sandbox-v1',
      checkerModelFamily: 'deterministic-sympy-ast',
      obligationId: primaryObligationId,
      blockId: firstBlock.blockId,
      blockDigest: args.revision.blockDigests[firstBlock.blockId] ?? '',
      answerRevisionId: args.revision.revisionId,
      answerDigest: args.revision.answerDigest,
      sourceVersion: args.snapshot.sourceVersion,
      representationDigest: args.snapshot.representationDigest,
      assumptionRevision: args.snapshot.assumptionRevision,
      scope,
      outcome,
    });
  }

  return { receipts, hasFailed };
}

export function createV83VerifiedStemDbPort(rpcClient: ServiceRoleRpcClient): V83VerifiedStemDbPort {
  return {
    async loadRunForWorker(runId, deploymentEpoch) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_load_run_for_worker', {
        p_run_id: runId,
        p_deployment_epoch: deploymentEpoch,
      });
      if (error) return null;
      const obj = asObj(data);
      if (!obj || typeof obj.error === 'string') return null;
      return obj as unknown as V83WorkerLoadedRun;
    },

    async saveAnswerRevision(args) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_save_answer_revision', {
        p_run_id: args.runId,
        p_owner_id: args.ownerId,
        p_revision_number: args.revisionNumber,
        p_solver_endpoint_id: args.solverEndpointId,
        p_solver_model_family: args.solverModelFamily,
        p_answer_digest: args.answerDigest,
        p_blocks_json: args.blocks,
        p_block_digests_json: args.blockDigests,
        p_financial_state: args.financialState,
      });
      if (error) return { ok: false, error: 'rpc_error' };
      const obj = asObj(data);
      if (!obj || typeof obj.error === 'string') {
        return { ok: false, error: sanitizeOpaqueReasonCode(typeof obj?.error === 'string' ? obj.error : null, 'save_revision_failed') };
      }
      return {
        ok: obj.ok === true,
        revisionId: typeof obj.revisionId === 'string' ? obj.revisionId : undefined,
        cancelled: obj.cancelled === true,
      };
    },

    async recordCheckReceipts(args) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_record_check_receipts', {
        p_run_id: args.runId,
        p_revision_id: args.revisionId,
        p_owner_id: args.ownerId,
        p_stage_name: args.stageName,
        p_receipts_json: args.receipts,
        ...(args.financialState ? { p_financial_state: args.financialState } : {}),
      });
      if (error) return { ok: false, error: 'rpc_error' };
      const obj = asObj(data);
      if (!obj || typeof obj.error === 'string') {
        return { ok: false, error: sanitizeOpaqueReasonCode(typeof obj?.error === 'string' ? obj.error : null, 'record_receipts_failed') };
      }
      return { ok: obj.ok === true, recorded: typeof obj.recorded === 'number' ? obj.recorded : 0 };
    },

    async publishRun(args) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_publish_run', {
        p_run_id: args.runId,
        p_owner_id: args.ownerId,
        p_revision_id: args.revisionId,
        p_verification_label: args.verificationLabel,
        p_deployment_epoch: args.deploymentEpoch,
        ...(args.financialState ? { p_financial_state: args.financialState } : {}),
      });
      if (error) return { published: false, error: 'rpc_error' };
      const obj = asObj(data);
      if (!obj || typeof obj.error === 'string') {
        return { published: false, error: sanitizeOpaqueReasonCode(typeof obj?.error === 'string' ? obj.error : null, 'publish_failed') };
      }
      return {
        published: obj.published === true,
        idempotent: obj.idempotent === true,
        reason: typeof obj.reason === 'string' ? sanitizeOpaqueReasonCode(obj.reason, 'publish_blocked') : undefined,
      };
    },

    async markRunTerminal(args) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_mark_run_terminal', {
        p_run_id: args.runId,
        p_owner_id: args.ownerId,
        p_student_visible_state: args.studentVisibleState,
        ...(args.financialState ? { p_financial_state: args.financialState } : {}),
        p_reason_code: sanitizeOpaqueReasonCode(args.reasonCode, 'workflow_failed'),
      });
      if (error) return { ok: false, error: 'rpc_error' };
      const obj = asObj(data);
      if (!obj || typeof obj.error === 'string') {
        return { ok: false, error: sanitizeOpaqueReasonCode(typeof obj?.error === 'string' ? obj.error : null, 'mark_terminal_failed') };
      }
      return {
        ok: obj.ok === true,
        preservedState: typeof obj.preservedState === 'string' ? obj.preservedState : undefined,
      };
    },

    async invalidateAnswerRevision(args) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_invalidate_answer_revision', {
        p_run_id: args.runId,
        p_owner_id: args.ownerId,
        p_revision_id: args.revisionId,
        p_reason_code: sanitizeOpaqueReasonCode(args.reasonCode, 'superseded_by_repair'),
      });
      if (error) return { invalidated: false, error: 'rpc_error' };
      const obj = asObj(data);
      if (!obj || typeof obj.error === 'string') {
        return {
          invalidated: false,
          error: sanitizeOpaqueReasonCode(typeof obj?.error === 'string' ? obj.error : null, 'invalidate_revision_failed'),
        };
      }
      return {
        invalidated: obj.invalidated === true,
        idempotent: obj.idempotent === true,
      };
    },

    async setManifestCropDigests(args) {
      const { data, error } = await rpcClient.rpc('course_ai_v83_set_manifest_crop_digests', {
        p_run_id: args.runId,
        p_owner_id: args.ownerId,
        p_authorized_crop_digests: args.authorizedCropDigests,
      });
      if (error) return { ok: false, error: 'rpc_error' };
      const obj = asObj(data);
      if (!obj || typeof obj.error === 'string') {
        return {
          ok: false,
          error: sanitizeOpaqueReasonCode(typeof obj?.error === 'string' ? obj.error : null, 'set_crop_digests_failed'),
        };
      }
      return {
        ok: obj.ok === true,
        count: typeof obj.count === 'number' ? obj.count : 0,
      };
    },
  };
}

/**
 * Executes the complete PR B2a Basic Durable Verified STEM pipeline
 * (1 Solver + Bounded Scientific Checks + 1 Independent V2 Critic, `maxRepairs = 0`),
 * enforcing live Fence 1 before both external calls and live Fence 2 before atomic publish.
 */
export async function executeBasicV83VerifiedStemRun(args: {
  readonly input: PseudonymousV83RunInput;
  readonly db: V83VerifiedStemDbPort;
  readonly solverProfile: EndpointIndependenceProfile;
  readonly criticProfile: EndpointIndependenceProfile;
  readonly evaluateDeliveryFence: (
    run: V83WorkerLoadedRun,
    phase: 'pre_disclosure' | 'pre_release',
  ) => Promise<DeliveryFenceState>;
  readonly runSolver: (run: V83WorkerLoadedRun) => Promise<V83BasicSolverResult>;
  readonly criticAdapter: CoverageCriticAdapter;
  readonly runSandbox?: (req: ScientificSandboxRequest) => Promise<ScientificSandboxReceipt>;
}): Promise<PseudonymousV83RunOutcome> {
  assertPseudonymousWorkflowPayload(args.input);

  const run = await args.db.loadRunForWorker(args.input.runId, args.input.deploymentEpoch);
  if (!run) {
    return {
      runId: args.input.runId,
      studentVisibleState: 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: 'run_not_found',
    };
  }

  if (run.studentVisibleState === 'published') {
    return {
      runId: run.runId,
      studentVisibleState: 'published',
      verificationLabel: null,
      reasonCode: 'already_published',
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
    const termState = reason === 'deadline_exceeded' ? 'expired' : 'failed';
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: termState,
      reasonCode: reason,
    });
    return {
      runId: run.runId,
      studentVisibleState: termState,
      verificationLabel: 'verification_inconclusive',
      reasonCode: reason,
    };
  }

  // Live Fence 1 BEFORE Solver dispatch.
  const preSolverFence = await args.evaluateDeliveryFence(run, 'pre_disclosure');
  const snapshot = buildProblemSnapshotFromWorkerRun(run, preSolverFence.sessionId);
  if (!snapshot) {
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: 'failed',
      reasonCode: 'invalid_snapshot',
    });
    return {
      runId: run.runId,
      studentVisibleState: 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: 'invalid_snapshot',
    };
  }

  const fence1SolverCheck = validateDeliveryFenceMatchesSnapshot(snapshot, preSolverFence, run.ownerId);
  if (!fence1SolverCheck.ok) {
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: 'failed',
      reasonCode: 'fence1_solver_blocked',
    });
    return {
      runId: run.runId,
      studentVisibleState: 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: 'fence1_solver_blocked',
    };
  }

  // Independence preflight BEFORE Solver egress.
  const independence = validateCriticIndependence({
    solver: args.solverProfile,
    critic: args.criticProfile,
    snapshot,
    role: 'V2',
  });
  if (!independence.ok) {
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: 'failed',
      reasonCode: independence.reasonCode,
    });
    return {
      runId: run.runId,
      studentVisibleState: 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: independence.reasonCode,
    };
  }

  // Stage 1: Single Solver dispatch (maxRetries = 0, maxRepairs = 0 in B2a).
  const solverRes = await args.runSolver(run);
  if (!solverRes.ok || !solverRes.blocks || solverRes.blocks.length === 0) {
    const reason = sanitizeOpaqueReasonCode(solverRes.reasonCode, 'solver_failed');
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: 'failed',
      financialState: solverRes.financialState === 'uncertain_quarantined' ? 'uncertain_quarantined' : 'released',
      reasonCode: reason,
    });
    return {
      runId: run.runId,
      studentVisibleState: 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: reason,
    };
  }

  const tempRevision = createAnswerRevision({
    revisionId: `${run.runId}:rev1`,
    solverEndpointId: args.solverProfile.endpointId,
    solverModelFamily: args.solverProfile.modelFamily,
    blocks: solverRes.blocks,
  });

  const savedRev = await args.db.saveAnswerRevision({
    runId: run.runId,
    ownerId: run.ownerId,
    revisionNumber: 1,
    solverEndpointId: args.solverProfile.endpointId,
    solverModelFamily: args.solverProfile.modelFamily,
    answerDigest: tempRevision.answerDigest,
    blocks: tempRevision.blocks,
    blockDigests: tempRevision.blockDigests,
    financialState: solverRes.financialState === 'uncertain_quarantined' ? 'uncertain_quarantined' : 'settled',
  });
  if (!savedRev.ok || !savedRev.revisionId) {
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: 'failed',
      reasonCode: 'revision_persist_failed',
    });
    return {
      runId: run.runId,
      studentVisibleState: 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: 'revision_persist_failed',
    };
  }
  if (savedRev.cancelled) {
    return {
      runId: run.runId,
      studentVisibleState: 'cancelled',
      verificationLabel: null,
      reasonCode: 'run_cancelled',
    };
  }

  const revision: AnswerRevision = {
    ...tempRevision,
    revisionId: savedRev.revisionId,
  };

  // Stage 2: Bounded Scientific Sandbox Checks (contract-bound to problemDigest + answerDigest).
  const sciChecks = await runBoundedScientificChecksForRevision({
    runId: run.runId,
    snapshot,
    revision,
    checks: solverRes.scientificChecks ?? [],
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
        financialState: solverRes.financialState === 'uncertain_quarantined' ? 'uncertain_quarantined' : 'settled',
        reasonCode: 'scientific_receipt_persist_failed',
      });
      return {
        runId: run.runId,
        studentVisibleState: 'failed',
        verificationLabel: 'verification_inconclusive',
        reasonCode: 'scientific_receipt_persist_failed',
      };
    }
  }

  // Stage 3: Live Fence 1 BEFORE Independent V2 Critic dispatch!
  const reloadedBeforeCritic = await args.db.loadRunForWorker(run.runId, args.input.deploymentEpoch);
  if (!reloadedBeforeCritic || reloadedBeforeCritic.cancelRequestedAt || reloadedBeforeCritic.studentVisibleState === 'cancelled') {
    return {
      runId: run.runId,
      studentVisibleState: 'cancelled',
      verificationLabel: null,
      reasonCode: 'run_cancelled',
    };
  }
  if (reloadedBeforeCritic.gateBlockedReason || !reloadedBeforeCritic.sourcesAuthorized) {
    const reason = sanitizeOpaqueReasonCode(reloadedBeforeCritic.gateBlockedReason ?? 'source_revoked', 'fence1_critic_blocked');
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: reason === 'deadline_exceeded' ? 'expired' : 'failed',
      reasonCode: reason,
    });
    return {
      runId: run.runId,
      studentVisibleState: reason === 'deadline_exceeded' ? 'expired' : 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: reason,
    };
  }
  const preCriticFence = await args.evaluateDeliveryFence(reloadedBeforeCritic, 'pre_disclosure');
  const fence1CriticCheck = validateDeliveryFenceMatchesSnapshot(snapshot, preCriticFence, run.ownerId);
  if (!fence1CriticCheck.ok) {
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: 'failed',
      reasonCode: 'fence1_critic_blocked',
    });
    return {
      runId: run.runId,
      studentVisibleState: 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: 'fence1_critic_blocked',
    };
  }

  const criticRes = await runIndependentCriticVerification({
    snapshot,
    answerRevision: revision,
    solverProfile: args.solverProfile,
    criticProfile: args.criticProfile,
    question: run.manifest.questionText,
    authorizedEvidenceText: run.manifest.evidenceExcerpts.join('\n\n'),
    v1ToolReceiptsSummary: sciChecks.receipts.map((r) => `${r.scope}:${r.outcome}`).join(',') || 'none',
    role: 'V2',
    adapter: args.criticAdapter,
    allowStarvationRetry: false,
  });

  // Preserve Solver uncertain_quarantined flag even if Critic later settles cleanly!
  const combinedFinancialState: 'settled' | 'uncertain_quarantined' =
    solverRes.financialState === 'uncertain_quarantined' ||
    criticRes.telemetry?.ledgerOutcome === 'uncertain'
      ? 'uncertain_quarantined'
      : 'settled';

  if (criticRes.receipts.length > 0) {
    const criticSave = await args.db.recordCheckReceipts({
      runId: run.runId,
      revisionId: revision.revisionId,
      ownerId: run.ownerId,
      stageName: 'critic',
      receipts: criticRes.receipts,
      financialState: combinedFinancialState,
    });
    if (!criticSave.ok) {
      await args.db.markRunTerminal({
        runId: run.runId,
        ownerId: run.ownerId,
        studentVisibleState: 'failed',
        financialState: combinedFinancialState,
        reasonCode: 'critic_receipt_persist_failed',
      });
      return {
        runId: run.runId,
        studentVisibleState: 'failed',
        verificationLabel: 'verification_inconclusive',
        reasonCode: 'critic_receipt_persist_failed',
      };
    }
  }

  // Stage 4: Live Fence 2 BEFORE Publication Gate & Atomic Publish!
  const reloadedBeforePublish = await args.db.loadRunForWorker(run.runId, args.input.deploymentEpoch);
  if (!reloadedBeforePublish || reloadedBeforePublish.cancelRequestedAt || reloadedBeforePublish.studentVisibleState === 'cancelled') {
    return {
      runId: run.runId,
      studentVisibleState: 'cancelled',
      verificationLabel: null,
      reasonCode: 'run_cancelled',
    };
  }

  const preReleaseFence = await args.evaluateDeliveryFence(reloadedBeforePublish, 'pre_release');
  const allReceipts: CheckReceipt[] = [...sciChecks.receipts, ...criticRes.receipts];
  const gate = evaluatePublicationGate({
    snapshot,
    deliveryFence: preReleaseFence,
    answerRevision: revision,
    receipts: allReceipts,
  });

  // If Fence 2 failed (revoked session/source/epoch), NEVER publish!
  const fence2Check = validateDeliveryFenceMatchesSnapshot(snapshot, preReleaseFence, run.ownerId);
  if (!fence2Check.ok) {
    await args.db.markRunTerminal({
      runId: run.runId,
      ownerId: run.ownerId,
      studentVisibleState: 'failed',
      financialState: combinedFinancialState,
      reasonCode: 'fence2_publish_blocked',
    });
    return {
      runId: run.runId,
      studentVisibleState: 'failed',
      verificationLabel: 'verification_inconclusive',
      reasonCode: 'fence2_publish_blocked',
    };
  }

  const hasAnyFailedCheck =
    sciChecks.hasFailed || criticRes.receipts.some((r) => r.outcome === 'fail');
  const criticRejectedOrFailed = criticRes.status !== 'verified_receipts';
  const verificationLabel = classifyV83VerificationLabel({
    gate,
    hasCourseEvidence: run.manifest.evidenceExcerpts.length > 0,
    hasAnyScientificCheck: sciChecks.receipts.length > 0,
    hasAnyFailedCheck,
    criticRejectedOrFailed,
  });

  const pubRes = await args.db.publishRun({
    runId: run.runId,
    ownerId: run.ownerId,
    revisionId: revision.revisionId,
    verificationLabel,
    deploymentEpoch: args.input.deploymentEpoch,
    financialState: combinedFinancialState,
  });

  if (!pubRes.published) {
    const reason = sanitizeOpaqueReasonCode(pubRes.reason ?? pubRes.error, 'publish_blocked');
    const state =
      reason === 'run_cancelled'
        ? 'cancelled'
        : reason === 'deadline_exceeded'
          ? 'expired'
          : 'failed';
    return {
      runId: run.runId,
      studentVisibleState: state,
      verificationLabel: state === 'cancelled' ? null : 'verification_inconclusive',
      reasonCode: reason,
    };
  }

  const outcome: PseudonymousV83RunOutcome = {
    runId: run.runId,
    studentVisibleState: 'published',
    verificationLabel,
    reasonCode: 'published_ok',
  };
  assertPseudonymousWorkflowPayload(outcome);
  return outcome;
}

export function buildPseudonymousStageInput(
  runId: string,
  stageName: PseudonymousWorkflowStageInput['stageName'],
  deploymentEpoch: number,
): PseudonymousWorkflowStageInput {
  const payload: PseudonymousWorkflowStageInput = {
    runId,
    stageName,
    repairGen: V83_BASIC_MAX_REPAIRS,
    deploymentEpoch,
  };
  assertPseudonymousWorkflowPayload(payload);
  return payload;
}
