import { randomUUID } from 'node:crypto';
import { after } from 'next/server';
import { getServiceRoleSupabase } from '../supabase/service.ts';
import { recordCanaryDebugTrace, type CanaryDebugTraceInput } from '../ai/canary-debug-trace.ts';

function scheduleTrace(input: CanaryDebugTraceInput): void {
  const run = async () => {
    try {
      await recordCanaryDebugTrace(input);
    } catch {
      // Never fail a user turn on trace capture
    }
  };
  try {
    after(run);
  } catch {
    void run();
  }
}
import {
  buildOpenRouterTutorRequest,
  fetchOpenRouterTransport,
  interpretOpenRouterTransportOutcome,
  validateOpenRouterOrigin,
} from '../ai/openrouter-gateway.ts';
import {
  createCourseAiLedgerPort,
  defaultReleasePostureForEnvironment,
  intersectReleasePosture,
  loadActiveRoutingState,
  resolveDeploymentReleasePosture,
} from '../ai/runtime-ledger.ts';
import {
  createPublicServiceRoleRpcAdapter,
  resolveLiveTutorRuntimeConfig,
} from '../ai/live-tutor.ts';
import { validateEndpointApproval, type EndpointApprovalRecord } from '../ai/gateway-policy.ts';
import {
  compileWorkspaceAssistantPrompt,
  WORKSPACE_ASSISTANT_PROMPT_VERSION,
  type WorkspaceChatHistoryTurn,
} from './prompt.ts';
import {
  WORKSPACE_ASSISTANT_SCHEMA_NAME,
  WORKSPACE_ASSISTANT_STRICT_JSON_SCHEMA,
  validateAndNormalizeAssistantTurn,
} from './validator.ts';
import type {
  StagedFilePromptContext,
  ValidatedWorkspaceAssistantTurn,
  WorkspaceLiveSnapshot,
} from './types.ts';

const MAX_RESPONSE_BYTES = 512 * 1024;
const ROUTE_DEADLINE_MS = 52_000; // Leaves 8s safety margin under maxDuration = 60s
const ATTEMPT_TIMEOUT_MS = 42_000;
const MIN_BACKUP_REMAINING_MS = 10_000;
const SETTLE_RESERVE_MS = 5_000;
const WORKSPACE_ASSISTANT_MAX_OUTPUT_TOKENS = 2400;
const FALLBACK_STANDARD_MAX_OUTPUT_TOKENS = 1200;
const STRICT_SCHEMA_OVERHEAD_TOKENS =
  Math.ceil(JSON.stringify(WORKSPACE_ASSISTANT_STRICT_JSON_SCHEMA).length / 3) + 200;
const RETRYABLE_RESERVE_ERRORS = new Set<string>(['endpoint_quarantined', 'endpoint_expired', 'endpoint_not_approved']);

export interface WorkspaceAssistantModelMeta {
  readonly endpointId: string;
  readonly modelRevision: string;
  readonly provider: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
}

export type RunWorkspaceAssistantResult =
  | {
      readonly ok: true;
      readonly turn: ValidatedWorkspaceAssistantTurn;
      readonly modelMeta: WorkspaceAssistantModelMeta;
      readonly correlationId: string;
    }
  | {
      readonly ok: false;
      readonly errorCode: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly correlationId: string;
    };

function pickPreferredEndpoints(routing: {
  readonly primaryEndpoint: EndpointApprovalRecord | null;
  readonly backupEndpoint: EndpointApprovalRecord | null;
  readonly escalationEndpoint?: EndpointApprovalRecord | null;
  readonly escalationBackupEndpoint?: EndpointApprovalRecord | null;
}): readonly EndpointApprovalRecord[] {
  const candidates: EndpointApprovalRecord[] = [];
  const seen = new Set<string>();
  const add = (ep: EndpointApprovalRecord | null | undefined) => {
    if (!ep || seen.has(ep.endpointId)) return;
    const check = validateEndpointApproval(ep, new Date());
    if (!check.ok || ep.modality !== 'text') return;
    seen.add(ep.endpointId);
    candidates.push(ep);
  };

  // Prefer high-accuracy paid model (gpt-6.1-terra = escalationEndpoint in prod config),
  // then paid flagship backup (gpt-6.2-sol = escalationBackupEndpoint),
  // then fast affordable backups (deepseek-v4.1-flash / gpt-6-luna).
  add(routing.escalationEndpoint);
  add(routing.escalationBackupEndpoint);
  add(routing.backupEndpoint);
  add(routing.primaryEndpoint);
  return candidates;
}

function estimateInputTokens(totalChars: number): number {
  return Math.max(200, Math.min(80_000, Math.ceil(totalChars / 3.4) + STRICT_SCHEMA_OVERHEAD_TOKENS));
}

export async function runWorkspaceAssistantTurn(input: {
  readonly userId: string;
  readonly conversationId: string | null;
  readonly message: string;
  readonly history: readonly WorkspaceChatHistoryTurn[];
  readonly snapshot: WorkspaceLiveSnapshot;
  readonly stagedFile?: (StagedFilePromptContext & { readonly duplicateDocumentId: string | null }) | null;
  readonly stagedFiles?: readonly (StagedFilePromptContext & { readonly duplicateDocumentId: string | null })[];
  readonly idempotencyKey: string;
}): Promise<RunWorkspaceAssistantResult> {
  const startedMs = performance.now();
  const correlationId = randomUUID();
  const runtimeCfg = resolveLiveTutorRuntimeConfig();

  if (!runtimeCfg.environment || !runtimeCfg.openRouterApiKey) {
    return {
      ok: false,
      errorCode: 'ai_unavailable',
      message: 'AI assistant is not configured on this server.',
      retryable: false,
      correlationId,
    };
  }

  let origin: string;
  try {
    origin = validateOpenRouterOrigin(runtimeCfg.openRouterOrigin, {
      allowLoopbackMock: runtimeCfg.allowLoopbackMock ?? runtimeCfg.environment === 'local',
    });
  } catch {
    return {
      ok: false,
      errorCode: 'ai_unavailable',
      message: 'Provider gateway origin is not valid.',
      retryable: false,
      correlationId,
    };
  }

  const serviceClient = getServiceRoleSupabase();
  if (!serviceClient) {
    return {
      ok: false,
      errorCode: 'ai_unavailable',
      message: 'AI ledger service is unavailable.',
      retryable: false,
      correlationId,
    };
  }

  const serviceRpc = createPublicServiceRoleRpcAdapter(async (fn, args) => {
    const { data, error } = await serviceClient.rpc(fn as never, args as never);
    return { data, error };
  });
  const routing = await loadActiveRoutingState(serviceRpc, {
    environment: runtimeCfg.environment,
    userId: input.userId,
  });
  if (!routing) {
    return {
      ok: false,
      errorCode: 'ai_unavailable',
      message: 'Could not load AI routing configuration.',
      retryable: true,
      correlationId,
    };
  }

  if (
    routing.emergencyControls.globalAiDisabled ||
    routing.emergencyControls.externalInferenceDisabled ||
    !routing.configValid ||
    routing.activeProfile === 'lean'
  ) {
    return {
      ok: false,
      errorCode: 'ai_disabled',
      message: 'AI assistant is currently paused by workspace policy.',
      retryable: false,
      correlationId,
    };
  }

  const deploymentPosture = resolveDeploymentReleasePosture(process.env, runtimeCfg.environment);
  const dbPosture = routing.releasePosture ?? defaultReleasePostureForEnvironment(runtimeCfg.environment);
  const effectivePosture = intersectReleasePosture(deploymentPosture, dbPosture);
  if (effectivePosture === 'NO_GO' || (effectivePosture === 'CANARY' && routing.canaryEligible !== true)) {
    return {
      ok: false,
      errorCode: 'ai_disabled',
      message: 'AI assistant is not enabled for this account yet.',
      retryable: false,
      correlationId,
    };
  }

  if (routing.budget.accountPaused || !routing.budget.policyConfigured || routing.budget.remainingBudgetMicroUsd <= 0n) {
    return {
      ok: false,
      errorCode: 'budget_limit',
      message: 'AI budget limit reached for this billing period.',
      retryable: false,
      correlationId,
    };
  }

  const endpoints = pickPreferredEndpoints(routing);
  if (endpoints.length === 0) {
    return {
      ok: false,
      errorCode: 'ai_unavailable',
      message: 'No approved text model endpoint is currently active.',
      retryable: false,
      correlationId,
    };
  }

  const allStagedFiles =
    input.stagedFiles && input.stagedFiles.length > 0
      ? input.stagedFiles
      : input.stagedFile
        ? [input.stagedFile]
        : [];

  const compiledPrompt = compileWorkspaceAssistantPrompt({
    message: input.message,
    history: input.history,
    snapshot: input.snapshot,
    stagedFiles: allStagedFiles,
  });

  const ledger = createCourseAiLedgerPort(serviceRpc);
  const estInputTokens = estimateInputTokens(compiledPrompt.totalChars);
  const attemptsLog: Record<string, unknown>[] = [];

  for (let idx = 0; idx < Math.min(endpoints.length, 2); idx += 1) {
    const remainingRouteMs = ROUTE_DEADLINE_MS - (performance.now() - startedMs);
    if (idx > 0 && remainingRouteMs < MIN_BACKUP_REMAINING_MS) {
      break;
    }
    const attemptTimeoutMs = Math.max(
      3_000,
      Math.min(ATTEMPT_TIMEOUT_MS, Math.floor(remainingRouteMs - SETTLE_RESERVE_MS)),
    );
    const endpoint = endpoints[idx]!;
    const qualifiedMaxOut = endpoint.capabilityProfile?.maxOutputTokens;
    const maxOutputTokens = Math.min(
      WORKSPACE_ASSISTANT_MAX_OUTPUT_TOKENS,
      typeof qualifiedMaxOut === 'number' && qualifiedMaxOut >= 512
        ? qualifiedMaxOut
        : FALLBACK_STANDARD_MAX_OUTPUT_TOKENS,
    );

    let built: ReturnType<typeof buildOpenRouterTutorRequest>;
    try {
      built = buildOpenRouterTutorRequest({
        endpoint,
        compiledPrompt,
        maxOutputTokens,
        temperature: 0.1,
        useStrictSchema: true,
        customJsonSchema: {
          name: WORKSPACE_ASSISTANT_SCHEMA_NAME,
          schema: WORKSPACE_ASSISTANT_STRICT_JSON_SCHEMA,
        },
        now: new Date(),
      });
    } catch {
      continue;
    }

    const leafKey = idx === 0 ? `wa:${input.idempotencyKey}:primary` : `wa:${input.idempotencyKey}:backup`;
    const reserved = await ledger.reserve({
      userId: input.userId,
      runId: null,
      jobId: null,
      endpointId: endpoint.endpointId,
      capability: 'tutor',
      quotaGroup: 'student_pool',
      periodKey: routing.budget.periodKey,
      payloadSha256: built.payloadSha256,
      idempotencyKey: leafKey,
      estInputTokens,
      estOutputTokens: maxOutputTokens,
    });

    if ('error' in reserved) {
      attemptsLog.push({ endpointId: endpoint.endpointId, stage: 'reserve', error: reserved.error });
      if (RETRYABLE_RESERVE_ERRORS.has(reserved.error)) {
        continue;
      }
      if (reserved.error.includes('budget')) {
        return {
          ok: false,
          errorCode: 'budget_limit',
          message: 'AI budget limit reached for this billing period.',
          retryable: false,
          correlationId,
        };
      }
      if (reserved.error === 'account_ai_paused') {
        return {
          ok: false,
          errorCode: 'ai_disabled',
          message: 'AI assistant is currently paused for this account.',
          retryable: false,
          correlationId,
        };
      }
      return {
        ok: false,
        errorCode: reserved.error.includes('idempotency') ? 'idempotency_conflict' : 'provider_unavailable',
        message: 'This request could not be reserved safely. Please start a fresh message.',
        retryable: !reserved.error.includes('idempotency'),
        correlationId,
      };
    }

    const claimed = await ledger.claim(reserved.attemptId, input.userId);
    if ('error' in claimed) {
      attemptsLog.push({ endpointId: endpoint.endpointId, stage: 'claim', error: claimed.error, state: claimed.state });
      const inFlight = claimed.state === 'sending';
      return {
        ok: false,
        errorCode: inFlight ? 'request_in_flight' : 'attempt_already_terminal',
        message: inFlight
          ? 'This request is already being processed. Please wait a moment.'
          : 'This attempt already finished. Click Retry to start a fresh attempt.',
        retryable: true,
        correlationId,
      };
    }

    let transportOutcome;
    try {
      transportOutcome = await fetchOpenRouterTransport.sendChatCompletion({
        origin,
        apiKey: runtimeCfg.openRouterApiKey,
        serializedBody: built.serializedBody,
        maxResponseBytes: MAX_RESPONSE_BYTES,
        signal: AbortSignal.timeout(attemptTimeoutMs),
        nowMs: Date.now(),
      });
    } catch {
      transportOutcome = { kind: 'transport_error' as const };
    }

    const interpreted = interpretOpenRouterTransportOutcome(
      transportOutcome,
      endpoint.modelRevision,
      endpoint.provider,
    );

    if (interpreted.kind === 'billed') {
      const settled = await ledger.settle({
        attemptId: reserved.attemptId,
        receiptId: interpreted.receipt.generationId,
        inputTokens: interpreted.receipt.inputTokens,
        outputTokens: interpreted.receipt.outputTokens,
        outcome: 'settled',
        httpStatus: 200,
        retryAfterSec: null,
        reportedMicroUsd: interpreted.receipt.reportedMicroUsd,
        servedModelRevision: interpreted.receipt.servedModelRevision,
        servedProvider: interpreted.receipt.servedProvider,
        cachedInputTokens: interpreted.receipt.cachedInputTokens,
        reasoningOutputTokens: interpreted.receipt.reasoningOutputTokens,
        modelRevisionDrift: interpreted.receipt.modelRevisionDrift,
        providerDrift: interpreted.receipt.providerDrift,
        suspiciousZeroCost: interpreted.receipt.suspiciousZeroCost,
      });

      if ('error' in settled) {
        attemptsLog.push({ endpointId: endpoint.endpointId, stage: 'settle', error: settled.error });
        return {
          ok: false,
          errorCode: 'settlement_error',
          message: 'Could not finalize the response safely. Please try again.',
          retryable: true,
          correlationId,
        };
      }

      if (interpreted.receipt.providerDrift === true) {
        return {
          ok: false,
          errorCode: 'provider_policy_blocked',
          message: 'Response was blocked due to provider privacy policy mismatch.',
          retryable: true,
          correlationId,
        };
      }

      const choices = (interpreted.parsed as { choices?: unknown }).choices;
      const firstChoice = Array.isArray(choices) && choices.length > 0 ? choices[0] : null;
      const finishReason =
        firstChoice &&
        typeof firstChoice === 'object' &&
        'finish_reason' in firstChoice &&
        typeof (firstChoice as { finish_reason?: unknown }).finish_reason === 'string'
          ? (firstChoice as { finish_reason: string }).finish_reason
          : null;
      const rawContent =
        firstChoice &&
        typeof firstChoice === 'object' &&
        'message' in firstChoice &&
        typeof (firstChoice as { message?: { content?: unknown } }).message?.content === 'string'
          ? (firstChoice as { message: { content: string } }).message.content
          : '';

      const durationMs = Math.max(0, Math.round(performance.now() - startedMs));
      const settledMicroUsd = Number(settled.settledMicroUsd ?? 0n);

      if (finishReason === 'length') {
        scheduleTrace({
          correlationId,
          ownerId: input.userId,
          conversationId: input.conversationId,
          routeEvent: 'workspace_assistant_chat',
          outcome: 'fallback',
          failureCode: 'output_truncated',
          endpointId: endpoint.endpointId,
          modelRevision: endpoint.modelRevision,
          providerName: endpoint.provider,
          inputTokens: interpreted.receipt.inputTokens,
          outputTokens: interpreted.receipt.outputTokens,
          settledMicroUsd,
          totalMs: durationMs,
          promptText: input.message,
          rawModelOutput: rawContent,
        });
        return {
          ok: false,
          errorCode: 'output_truncated',
          message:
            'That request generated too many items for a single turn. Try splitting it into smaller batches or fewer files.',
          retryable: false,
          correlationId,
        };
      }

      try {
        const turn = validateAndNormalizeAssistantTurn(rawContent, {
          snapshot: input.snapshot,
          stagedFiles: allStagedFiles.map((f) => ({
            fileId: f.fileId,
            fileName: f.fileName,
            libraryCompatible: f.libraryCompatible,
            duplicateDocumentId: f.duplicateDocumentId,
          })),
        });

        scheduleTrace({
          correlationId,
          ownerId: input.userId,
          conversationId: input.conversationId,
          routeEvent: 'workspace_assistant_chat',
          routeIntent:
            allStagedFiles.length > 0
              ? `file_${allStagedFiles[0]!.structuredKind}`
              : 'workspace_organize',
          outcome: 'ok',
          routeTier: 'premium',
          activeProfile: 'workspace_assistant',
          endpointId: endpoint.endpointId,
          modelRevision: endpoint.modelRevision,
          providerName: endpoint.provider,
          schemaVersion: WORKSPACE_ASSISTANT_SCHEMA_NAME,
          activeSkill: WORKSPACE_ASSISTANT_PROMPT_VERSION,
          inputTokens: interpreted.receipt.inputTokens,
          outputTokens: interpreted.receipt.outputTokens,
          reasoningOutputTokens: interpreted.receipt.reasoningOutputTokens ?? 0,
          cachedInputTokens: interpreted.receipt.cachedInputTokens ?? 0,
          settledMicroUsd,
          totalMs: durationMs,
          promptText: input.message,
          inputContext: {
            stagedFilesCount: allStagedFiles.length,
            stagedFileNames: allStagedFiles.map((f) => f.fileName),
            subjectsCount: input.snapshot.subjects.length,
            foldersCount: input.snapshot.folders.length,
            tasksCount: input.snapshot.tasks.length,
            eventsCount: input.snapshot.events.length,
          },
          rawModelOutput: rawContent,
          responsePayload: {
            reply: turn.reply,
            snapshotKind: turn.snapshotKind,
            actionsCount: turn.actions.length,
            actionKinds: turn.actions.map((a) => a.kind),
            warnings: turn.warnings,
          },
          attempts: attemptsLog,
        });

        return {
          ok: true,
          turn,
          modelMeta: {
            endpointId: endpoint.endpointId,
            modelRevision: endpoint.modelRevision,
            provider: endpoint.provider,
            inputTokens: interpreted.receipt.inputTokens,
            outputTokens: interpreted.receipt.outputTokens,
            durationMs,
          },
          correlationId,
        };
      } catch (err) {
        const failCode = err instanceof Error ? err.message : 'invalid_model_output';
        scheduleTrace({
          correlationId,
          ownerId: input.userId,
          conversationId: input.conversationId,
          routeEvent: 'workspace_assistant_chat',
          outcome: 'fallback',
          failureCode: failCode,
          endpointId: endpoint.endpointId,
          modelRevision: endpoint.modelRevision,
          providerName: endpoint.provider,
          inputTokens: interpreted.receipt.inputTokens,
          outputTokens: interpreted.receipt.outputTokens,
          settledMicroUsd,
          totalMs: durationMs,
          promptText: input.message,
          rawModelOutput: rawContent,
        });
        return {
          ok: false,
          errorCode: failCode,
          message: 'The assistant returned an unreadable response. Please retry.',
          retryable: true,
          correlationId,
        };
      }
    }

    // Unbilled failure vs uncertain
    const settleOutcome = interpreted.kind === 'failed_unbilled' ? 'failed_unbilled' : 'uncertain';
    const settleRes = await ledger.settle({
      attemptId: reserved.attemptId,
      receiptId: null,
      inputTokens: 0,
      outputTokens: 0,
      outcome: settleOutcome,
      httpStatus: interpreted.httpStatus,
      retryAfterSec: interpreted.retryAfterSec,
      reportedMicroUsd: null,
    });
    attemptsLog.push({
      endpointId: endpoint.endpointId,
      kind: interpreted.kind,
      httpStatus: interpreted.httpStatus,
    });

    if (settleOutcome !== 'failed_unbilled' || 'error' in settleRes || !settleRes.backupAuthorized) {
      return {
        ok: false,
        errorCode: settleOutcome === 'uncertain' ? 'provider_timeout' : 'provider_unavailable',
        message: 'The AI provider could not complete this request right now. Please try again.',
        retryable: true,
        correlationId,
      };
    }
  }

  return {
    ok: false,
    errorCode: 'provider_unavailable',
    message: 'All AI endpoints are temporarily unavailable. Please try again in a moment.',
    retryable: true,
    correlationId,
  };
}
