/**
 * Pure, browser-safe wire contract for POST /api/assistant/ask.
 *
 * Single source of truth for transport byte limits, semantic character/turn caps,
 * coordinated client/server deadlines, immutable retry snapshots, HTTP/SSE error
 * classification, and conversation-scoped transient stream state.
 *
 * Zero Node-only imports so both browser components and server routes share it safely.
 */

export const ASK_WIRE_LIMITS = Object.freeze({
  maxBodyBytes: 16_384,
  bodySafetyMarginBytes: 256,
  maxQuestionChars: 1500,
  maxHistoryTurns: 4,
  maxHistoryTotalChars: 1600,
  maxSingleHistoryTurnChars: 400,
  serverDeadlineMs: 15_000,
  /**
   * Outer server route ceiling for V8.3 `premium` / `adaptive` reasoning turns (inside maxDuration=45s).
   * Non-premium profiles remain strictly bounded to `serverDeadlineMs` inside live-tutor.
   */
  premiumServerDeadlineMs: 26_000,
  serverSearchDeadlineMs: 8_000,
  serverBodyReadTimeoutMs: 2_500,
  /**
   * Coordinated client wait budget:
   * 2.5s max server body-read + 15.0s server generation budget + 4.5s nominal RTT/TLS/SSE margin.
   */
  clientTimeoutMs: 22_000,
  /**
   * Coordinated client wait budget accommodating longest adaptive/premium reasoning route + SSE close (F13):
   * 26.0s HTTP-entry server ceiling + 8.0s nominal RTT/TLS/SSE close margin.
   */
  premiumClientTimeoutMs: 34_000,
});

export interface ContractAskHistoryTurn {
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export interface ContractAskSource {
  readonly id: string;
  readonly name: string;
  readonly kind: 'chapter' | 'document';
}

export interface ContractGeneratedBlockLike {
  readonly type: string;
  readonly text?: string;
  readonly latex?: string;
  readonly steps?: readonly string[];
  readonly title?: string;
  readonly caption?: string;
  readonly headers?: readonly string[];
  readonly rows?: readonly (readonly string[])[];
  readonly variable?: string;
  readonly functionLabel?: string;
  readonly points?: readonly { readonly x?: string; readonly value?: string }[];
  readonly xLabel?: string;
  readonly yLabel?: string;
  readonly series?: readonly { readonly label?: string }[];
}

export interface ContractHistoryMessageLike {
  readonly sender: 'user' | 'assistant';
  readonly text: string;
  readonly retry?: boolean;
  readonly errorKind?: string;
  readonly generation?: {
    readonly mode?: string;
    readonly blocks?: readonly ContractGeneratedBlockLike[];
  };
}

export interface AskWireRequestPayload {
  readonly question: string;
  readonly mode?: 'auto';
  readonly conversationId?: string;
  readonly workingSetAction?: 'attach' | 'detach' | 'inherit';
  readonly expectedWorkingSetVersion?: number;
  readonly chapterId?: string;
  readonly documentId?: string;
  readonly documentName?: string;
  readonly generate?: boolean;
  readonly allowGeneralFallback?: boolean;
  readonly conversationHasHadDocuments?: boolean;
  readonly skillOverride?: string;
  readonly history?: readonly ContractAskHistoryTurn[];
  readonly timeZone?: string;
  readonly clientRequestId?: string;
}

export interface BuildAskWirePayloadParams {
  readonly question: string;
  readonly mode?: 'auto';
  readonly conversationId?: string;
  readonly workingSetAction?: 'attach' | 'detach' | 'inherit';
  readonly expectedWorkingSetVersion?: number;
  readonly source?: ContractAskSource;
  readonly chapterId?: string;
  readonly documentId?: string;
  readonly documentName?: string;
  readonly generate?: boolean;
  readonly allowGeneralFallback?: boolean;
  readonly conversationHasHadDocuments?: boolean;
  readonly skillOverride?: string;
  readonly history?: readonly ContractAskHistoryTurn[];
  readonly timeZone?: string;
  readonly clientRequestId?: string;
}

export interface ImmutableAskRetryPayload {
  readonly question: string;
  readonly conversationId?: string;
  readonly workingSetAction?: 'attach' | 'detach' | 'inherit';
  readonly expectedWorkingSetVersion?: number;
  readonly source?: ContractAskSource;
  readonly allowGeneralFallback?: boolean;
  readonly conversationHasHadDocuments?: boolean;
  readonly history: readonly ContractAskHistoryTurn[];
  readonly skillOverride?: string;
  readonly timeZone?: string;
  readonly idempotencyKey: string;
  readonly serializedBody: string;
  readonly serializedByteLength: number;
}

export type AskFailureKind =
  | 'sign_in_required'
  | 'mfa_required'
  | 'authorization_revoked'
  | 'bot_verification_failed'
  | 'body_too_large'
  | 'invalid_request'
  | 'idempotency_conflict'
  | 'rate_limited'
  | 'ai_disabled'
  | 'account_paused'
  | 'user_aborted'
  | 'client_timeout'
  | 'server_timeout'
  | 'stream_incomplete'
  | 'temporarily_unavailable';

export interface ClassifiedAskFailure {
  readonly kind: AskFailureKind;
  readonly text: string;
  readonly retry: boolean;
  readonly clearTransientEvidence: boolean;
  readonly retryAfterSec?: number;
}

export interface TransientStreamState<TCitation = unknown> {
  readonly conversationId: string;
  readonly attemptKey: string;
  readonly stage: string | null;
  readonly citations: readonly TCitation[];
  readonly active: boolean;
}

export interface TransientStreamGuard<TCitation = unknown> {
  readonly conversationId: string;
  readonly attemptKey: string;
  getState: () => TransientStreamState<TCitation>;
  isActiveFor: (currentConversationId: string) => boolean;
  applyStage: (stage: string, currentConversationId: string) => TransientStreamState<TCitation> | null;
  applyCitations: (
    citations: readonly TCitation[],
    currentConversationId: string,
  ) => TransientStreamState<TCitation> | null;
  clear: (reason?: string) => TransientStreamState<TCitation>;
  complete: () => TransientStreamState<TCitation>;
}

const textEncoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

function sliceByCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return '';
  const codePoints = [...text];
  if (codePoints.length <= maxCodePoints) return text;
  return codePoints.slice(0, maxCodePoints).join('');
}

function countCodePoints(text: string): number {
  return [...text].length;
}

export function buildAskWirePayload(params: BuildAskWirePayloadParams): AskWireRequestPayload {
  const chapterId = params.source?.kind === 'chapter' ? params.source.id : params.chapterId;
  const documentId = params.source?.kind === 'document' ? params.source.id : params.documentId;
  const conversationId = params.conversationId?.trim() || undefined;
  const workingSetAction =
    params.workingSetAction === 'attach' ||
    params.workingSetAction === 'detach' ||
    params.workingSetAction === 'inherit'
      ? params.workingSetAction
      : undefined;
  const expectedWorkingSetVersion =
    typeof params.expectedWorkingSetVersion === 'number' &&
    Number.isSafeInteger(params.expectedWorkingSetVersion) &&
    params.expectedWorkingSetVersion >= 0
      ? params.expectedWorkingSetVersion
      : undefined;
  const timeZone = params.timeZone?.trim() || undefined;
  const clientRequestId = params.clientRequestId?.trim() || undefined;
  const skillOverride =
    params.skillOverride && params.skillOverride !== 'auto' ? params.skillOverride : undefined;
  const history =
    params.history && params.history.length > 0
      ? params.history.map((turn) => ({ role: turn.role, content: turn.content }))
      : undefined;

  return {
    question: params.question,
    ...(params.mode ? { mode: params.mode } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(workingSetAction ? { workingSetAction } : {}),
    ...(expectedWorkingSetVersion !== undefined ? { expectedWorkingSetVersion } : {}),
    ...(chapterId ? { chapterId } : {}),
    ...(documentId ? { documentId } : {}),
    ...(params.documentName ? { documentName: params.documentName } : {}),
    ...(params.generate !== undefined ? { generate: params.generate } : {}),
    ...(params.allowGeneralFallback === true ? { allowGeneralFallback: true } : {}),
    ...(params.conversationHasHadDocuments !== undefined
      ? { conversationHasHadDocuments: params.conversationHasHadDocuments }
      : {}),
    ...(skillOverride ? { skillOverride } : {}),
    ...(history ? { history } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(clientRequestId ? { clientRequestId } : {}),
  };
}

export interface ResolveComposerWorkingSetActionParams {
  readonly isExplicitDetach: boolean;
  readonly hasScope: boolean;
  readonly isExplicitAttachOnTurn: boolean;
  readonly isNewConversationWithScope?: boolean;
}

/**
 * GetStudy Conversational Core v6 (PR 1):
 * Separates an explicit user attachment event (`'attach'`) from a merely retained composer
 * chip (`'inherit'`), and honors explicit detach (`'detach'`) first.
 *
 * Retained chips stay visible as available context without forcing every subsequent turn
 * (such as greetings, profile questions, calendar queries, or topic shifts) to behave like
 * a brand-new manual document attach.
 */
export function resolveComposerWorkingSetAction(
  params: ResolveComposerWorkingSetActionParams,
): 'attach' | 'detach' | 'inherit' {
  if (params.isExplicitDetach) return 'detach';
  if (params.hasScope && (params.isExplicitAttachOnTurn || params.isNewConversationWithScope === true)) {
    return 'attach';
  }
  return 'inherit';
}

export interface WorkingSetSyncSummaryLike {
  readonly scopeKind: 'none' | 'document' | 'chapter' | 'multi_document';
  readonly activeChapterId?: string | null;
  readonly documents: readonly {
    readonly documentId: string;
    readonly title?: string;
  }[];
  readonly invalidated?: boolean;
}

/**
 * Reconciles the composer's visible `source` chip against the authoritative server-owned
 * `workingSet` returned by `/api/assistant/ask` (v6 PR 1).
 *
 * Prevents detached PDFs ("Hors cours...", "Ask generally"), topic-shift chapter switches
 * (e.g. Chapitre 6 -> Chapitre 5), out-of-band invalidations, or stale multi-tab states
 * from resurrecting an outdated document on the next turn.
 */
export function reconcileComposerSourceWithWorkingSet(
  currentSource: ContractAskSource | undefined,
  workingSet: WorkingSetSyncSummaryLike | undefined,
): ContractAskSource | undefined {
  if (!workingSet) return currentSource;
  if (workingSet.invalidated || workingSet.scopeKind === 'none') {
    return undefined;
  }
  if (workingSet.scopeKind === 'document' && workingSet.documents.length === 1) {
    const serverDoc = workingSet.documents[0]!;
    if (currentSource?.kind === 'document' && currentSource.id === serverDoc.documentId) {
      return serverDoc.title && serverDoc.title !== currentSource.name
        ? { ...currentSource, name: serverDoc.title }
        : currentSource;
    }
    return {
      id: serverDoc.documentId,
      kind: 'document',
      name: serverDoc.title ?? currentSource?.name ?? 'Document',
    };
  }
  if (workingSet.scopeKind === 'chapter' && workingSet.activeChapterId) {
    if (currentSource?.kind === 'chapter' && currentSource.id === workingSet.activeChapterId) {
      return currentSource;
    }
    return {
      id: workingSet.activeChapterId,
      kind: 'chapter',
      name: currentSource?.name ?? 'Chapter',
    };
  }
  return currentSource;
}

export function serializeAskWirePayload(params: BuildAskWirePayloadParams): {
  readonly payload: AskWireRequestPayload;
  readonly serializedBody: string;
  readonly serializedByteLength: number;
} {
  const payload = buildAskWirePayload(params);
  const serializedBody = JSON.stringify(payload);
  return {
    payload,
    serializedBody,
    serializedByteLength: utf8ByteLength(serializedBody),
  };
}

export function canonicalizeHistoryTurnText(rawText: string): string {
  const normalized = rawText.replace(/\s+/g, ' ').trim().normalize('NFC');
  if (!normalized) return '';
  return sliceByCodePoints(normalized, ASK_WIRE_LIMITS.maxSingleHistoryTurnChars).trim();
}

export function extractCanonicalHistoryTurnText(message: ContractHistoryMessageLike): string {
  return canonicalizeHistoryTurnText(extractHistoryText(message));
}

function extractHistoryText(message: ContractHistoryMessageLike): string {
  if (
    message.sender === 'assistant' &&
    message.generation?.mode === 'generated' &&
    Array.isArray(message.generation.blocks) &&
    message.generation.blocks.length > 0
  ) {
    return message.generation.blocks
      .map((b) => {
        if (b.type === 'text_block') return b.text ?? '';
        if (b.type === 'formula_block') return b.latex ?? '';
        if (b.type === 'steps_block') return Array.isArray(b.steps) ? b.steps.join(' ') : '';
        if (b.type === 'table_block') {
          const head = Array.isArray(b.headers) ? b.headers.join(' | ') : '';
          const rows = Array.isArray(b.rows)
            ? b.rows.map((r: readonly string[]) => (Array.isArray(r) ? r.join(' | ') : '')).join('; ')
            : '';
          return [b.caption ?? '', head, rows].filter(Boolean).join(' ');
        }
        if (b.type === 'variation_table_block') {
          const pts = Array.isArray(b.points)
            ? b.points.map((p: { readonly x?: string }) => p?.x ?? '').filter(Boolean).join(', ')
            : '';
          return [b.title ?? '', b.functionLabel ?? '', pts].filter(Boolean).join(' ');
        }
        if (b.type === 'plot_block') {
          const labels = Array.isArray(b.series)
            ? b.series.map((s: { readonly label?: string }) => s?.label ?? '').filter(Boolean).join(', ')
            : '';
          return [b.title ?? '', `${b.xLabel ?? ''} vs ${b.yLabel ?? ''}`, labels].filter(Boolean).join(' ');
        }
        return `${b.title ?? ''}: ${b.text ?? ''}`;
      })
      .join(' ');
  }
  return message.text;
}

/**
 * Packs up to 4 recent conversation turns (<= 1,600 Unicode code points) while measuring
 * exact serialized UTF-8 JSON wire bytes of the complete request body against the 16 KiB cap.
 *
 * Excludes failed/error messages so transient error banners never pollute conversation context
 * or cause payload drift.
 */
export function buildBoundedAskHistory(
  messages: readonly ContractHistoryMessageLike[],
  baseParams: Omit<BuildAskWirePayloadParams, 'history'> & {
    readonly maxBodyBytes?: number;
    readonly safetyMarginBytes?: number;
  },
): ContractAskHistoryTurn[] {
  const maxBodyBytes = baseParams.maxBodyBytes ?? ASK_WIRE_LIMITS.maxBodyBytes;
  const safetyMarginBytes = baseParams.safetyMarginBytes ?? ASK_WIRE_LIMITS.bodySafetyMarginBytes;
  const effectiveByteCap = Math.max(0, maxBodyBytes - safetyMarginBytes);

  // If even the base payload without history exceeds the cap, attach zero history turns.
  if (serializeAskWirePayload({ ...baseParams, history: undefined }).serializedByteLength > effectiveByteCap) {
    return [];
  }

  let remainingCodePoints = ASK_WIRE_LIMITS.maxHistoryTotalChars;
  const packed: ContractAskHistoryTurn[] = [];

  for (let i = messages.length - 1; i >= 0 && packed.length < ASK_WIRE_LIMITS.maxHistoryTurns; i -= 1) {
    const m = messages[i];
    if (!m) continue;
    // Skip transient error banners or retryable failure replies so they never pollute history.
    if (m.errorKind || m.retry) continue;

    const normalized = extractHistoryText(m).replace(/\s+/g, ' ').trim().normalize('NFC');
    if (!normalized) continue;

    const perTurnLimit = Math.min(ASK_WIRE_LIMITS.maxSingleHistoryTurnChars, remainingCodePoints);
    if (perTurnLimit <= 0) break;

    const trimmed = sliceByCodePoints(normalized, perTurnLimit).trim();
    if (!trimmed) continue;

    const turnCodePoints = countCodePoints(trimmed);
    if (turnCodePoints > remainingCodePoints) continue;

    const candidateTurn: ContractAskHistoryTurn = {
      role: m.sender === 'user' ? 'user' : 'assistant',
      content: trimmed,
    };
    const candidateHistory = [candidateTurn, ...packed];
    const candidateSize = serializeAskWirePayload({
      ...baseParams,
      history: candidateHistory,
    }).serializedByteLength;

    if (candidateSize > effectiveByteCap) continue;

    packed.unshift(candidateTurn);
    remainingCodePoints -= turnCodePoints;
  }

  return packed;
}

/**
 * Captures and deep-freezes the exact request payload and Idempotency-Key BEFORE UI state mutates.
 * Replaying this snapshot guarantees byte-for-byte payload identity across retries and prevents
 * retry-induced 422 idempotency_payload_mismatch conflicts.
 */
export function createImmutableRetryPayload(
  params: BuildAskWirePayloadParams & {
    readonly idempotencyKey: string;
    readonly source?: ContractAskSource;
  },
): ImmutableAskRetryPayload {
  const frozenSource: ContractAskSource | undefined = params.source
    ? Object.freeze({
        id: params.source.id,
        name: params.source.name,
        kind: params.source.kind,
      })
    : undefined;

  const frozenHistory: readonly ContractAskHistoryTurn[] = Object.freeze(
    (params.history ?? []).map((turn) =>
      Object.freeze({
        role: turn.role,
        content: turn.content,
      }),
    ),
  );

  const timeZone = params.timeZone?.trim() || undefined;
  const skillOverride =
    params.skillOverride && params.skillOverride !== 'auto' ? params.skillOverride : undefined;

  const { serializedBody, serializedByteLength } = serializeAskWirePayload({
    question: params.question,
    mode: params.mode ?? 'auto',
    conversationId: params.conversationId,
    workingSetAction: params.workingSetAction,
    expectedWorkingSetVersion: params.expectedWorkingSetVersion,
    source: frozenSource,
    chapterId: params.chapterId,
    documentId: params.documentId,
    documentName: params.documentName,
    generate: params.generate,
    allowGeneralFallback: params.allowGeneralFallback,
    conversationHasHadDocuments: params.conversationHasHadDocuments,
    skillOverride,
    history: frozenHistory,
    timeZone,
    clientRequestId: params.idempotencyKey,
  });

  return Object.freeze({
    question: params.question,
    ...(params.conversationId ? { conversationId: params.conversationId.trim() } : {}),
    ...(params.workingSetAction ? { workingSetAction: params.workingSetAction } : {}),
    ...(params.expectedWorkingSetVersion !== undefined
      ? { expectedWorkingSetVersion: params.expectedWorkingSetVersion }
      : {}),
    ...(frozenSource ? { source: frozenSource } : {}),
    ...(params.allowGeneralFallback === true ? { allowGeneralFallback: true } : {}),
    ...(params.conversationHasHadDocuments !== undefined
      ? { conversationHasHadDocuments: params.conversationHasHadDocuments }
      : {}),
    history: frozenHistory,
    ...(skillOverride ? { skillOverride } : {}),
    ...(timeZone ? { timeZone } : {}),
    idempotencyKey: params.idempotencyKey,
    serializedBody,
    serializedByteLength,
  });
}

export function parseRetryAfterSeconds(headerValue: string | null | undefined): number | undefined {
  if (typeof headerValue !== 'string') return undefined;
  const trimmed = headerValue.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return undefined;
  return Math.min(parsed, 3600);
}

/**
 * Authoritative HTTP/SSE/transport error-to-UX classifier.
 *
 * Security & financial invariants:
 * - 422 idempotency_payload_mismatch is strictly non-retryable (`retry: false`) so the UI never
 *   auto-mints a fresh Idempotency-Key while the original paid attempt may still be settling.
 * - 401, 403/mfa, 400, 413, authorization_revoked, ai_disabled, and account_ai_paused are non-retryable.
 * - All failures instruct the UI to clear any transient streamed evidence (`clearTransientEvidence: true`).
 */
export function classifyAskFailure(input: {
  readonly status?: number;
  readonly errorCode?: string | null;
  readonly retryAfterSec?: number | null;
  readonly abortedByUser?: boolean;
  readonly timedOut?: boolean;
  readonly streamIncomplete?: boolean;
}): ClassifiedAskFailure {
  const code = input.errorCode?.trim().toLowerCase() ?? '';
  const status = input.status;
  const retryAfterSec =
    typeof input.retryAfterSec === 'number' && Number.isSafeInteger(input.retryAfterSec) && input.retryAfterSec >= 1
      ? Math.min(input.retryAfterSec, 3600)
      : undefined;

  if (input.abortedByUser) {
    return Object.freeze({
      kind: 'user_aborted',
      text: 'Request stopped. If the tutor was already finishing your answer, pressing Retry will safely check the same request.',
      retry: true,
      clearTransientEvidence: true,
    });
  }

  if (input.timedOut) {
    return Object.freeze({
      kind: 'client_timeout',
      text: 'This is taking longer than expected. The server may still be finishing your request — wait a moment or press Retry to check the same request safely.',
      retry: true,
      clearTransientEvidence: true,
    });
  }

  if (code === 'sign_in_required' || status === 401) {
    return Object.freeze({
      kind: 'sign_in_required',
      text: 'Your session expired. Sign in again to continue.',
      retry: false,
      clearTransientEvidence: true,
    });
  }

  if (code === 'mfa_aal2_required') {
    return Object.freeze({
      kind: 'mfa_required',
      text: 'Additional security verification is required. Complete sign-in verification and try again.',
      retry: false,
      clearTransientEvidence: true,
    });
  }

  if (code === 'authorization_revoked') {
    return Object.freeze({
      kind: 'authorization_revoked',
      text: 'Access to one or more sources or memory settings changed during this request. Reload your sources and ask again.',
      retry: false,
      clearTransientEvidence: true,
    });
  }

  if (code === 'bot_verification_failed') {
    return Object.freeze({
      kind: 'bot_verification_failed',
      text: 'Automated traffic check failed. Refresh the page and try again.',
      retry: false,
      clearTransientEvidence: true,
    });
  }

  if (code === 'body_too_large' || status === 413) {
    return Object.freeze({
      kind: 'body_too_large',
      text: 'Your question and conversation history are too long. Shorten your question or start a new conversation.',
      retry: false,
      clearTransientEvidence: true,
    });
  }

  if (code === 'idempotency_payload_mismatch' || status === 422) {
    return Object.freeze({
      kind: 'idempotency_conflict',
      text: 'This retry no longer matches the original request, which may still be settling. Send a new message only if you want to submit a separate question.',
      retry: false,
      clearTransientEvidence: true,
    });
  }

  if (
    code === 'invalid_request' ||
    code === 'invalid_idempotency_key' ||
    code === 'unsupported_media_type' ||
    code === 'csrf_origin_mismatch' ||
    status === 400 ||
    status === 415
  ) {
    return Object.freeze({
      kind: 'invalid_request',
      text: 'Your question could not be processed as formatted. Check its length (max 1,500 characters) and try again.',
      retry: false,
      clearTransientEvidence: true,
    });
  }

  if (code === 'rate_limited' || status === 429) {
    const waitText = retryAfterSec
      ? `Too many questions right now. Wait ${retryAfterSec} second${retryAfterSec === 1 ? '' : 's'} and try again.`
      : 'Too many questions right now. Wait a moment and try again.';
    return Object.freeze({
      kind: 'rate_limited',
      text: waitText,
      retry: true,
      clearTransientEvidence: true,
      ...(retryAfterSec ? { retryAfterSec } : {}),
    });
  }

  if (code === 'account_ai_paused') {
    return Object.freeze({
      kind: 'account_paused',
      text: 'AI tutoring is currently paused for your account. Check your settings or contact support.',
      retry: false,
      clearTransientEvidence: true,
    });
  }

  if (code === 'ai_disabled' || code === 'global_ai_disabled') {
    return Object.freeze({
      kind: 'ai_disabled',
      text: 'AI tutoring is temporarily disabled. Try again later.',
      retry: false,
      clearTransientEvidence: true,
    });
  }

  if (code === 'request_timeout' || status === 504) {
    return Object.freeze({
      kind: 'server_timeout',
      text: 'The tutor timed out before finishing. Wait a moment and press Retry to safely reuse your request.',
      retry: true,
      clearTransientEvidence: true,
    });
  }

  if (input.streamIncomplete) {
    return Object.freeze({
      kind: 'stream_incomplete',
      text: 'The connection dropped before the verified answer finished. Press Retry to check or complete the same request.',
      retry: true,
      clearTransientEvidence: true,
    });
  }

  return Object.freeze({
    kind: 'temporarily_unavailable',
    text: 'The assistant is temporarily unavailable. Please try again in a moment.',
    retry: true,
    clearTransientEvidence: true,
  });
}

export function resolveRetryScope(
  retryPayload: ImmutableAskRetryPayload | undefined,
  currentSource: ContractAskSource | undefined,
): ContractAskSource | undefined {
  return retryPayload ? retryPayload.source : currentSource;
}

export function formatProgressStageLabel(stage: string | null): string {
  switch (stage) {
    case 'verifying_sources':
      return 'Verifying your course sources…';
    case 'generating':
      return 'Drafting and verifying explanation…';
    default:
      return 'Working on your question…';
  }
}

/**
 * Conversation- and attempt-scoped transient SSE guard.
 * Ensures stale callbacks after switching conversations, cancelling, completing, or receiving
 * authorization_revoked/sign_in_required can never leak citations or overwrite another chat's UI.
 */
export function createTransientStreamGuard<TCitation = unknown>(
  conversationId: string,
  attemptKey: string,
): TransientStreamGuard<TCitation> {
  let state: TransientStreamState<TCitation> = Object.freeze({
    conversationId,
    attemptKey,
    stage: null,
    citations: Object.freeze([]),
    active: true,
  });

  const isActiveFor = (currentConversationId: string): boolean =>
    state.active && currentConversationId === conversationId;

  return {
    conversationId,
    attemptKey,
    getState: () => state,
    isActiveFor,
    applyStage: (stage: string, currentConversationId: string) => {
      if (!isActiveFor(currentConversationId)) return null;
      state = Object.freeze({
        ...state,
        stage,
      });
      return state;
    },
    applyCitations: (citations: readonly TCitation[], currentConversationId: string) => {
      if (!isActiveFor(currentConversationId)) return null;
      state = Object.freeze({
        ...state,
        citations: Object.freeze([...citations]),
      });
      return state;
    },
    clear: () => {
      state = Object.freeze({
        conversationId,
        attemptKey,
        stage: null,
        citations: Object.freeze([]),
        active: false,
      });
      return state;
    },
    complete: () => {
      state = Object.freeze({
        conversationId,
        attemptKey,
        stage: null,
        citations: Object.freeze([]),
        active: false,
      });
      return state;
    },
  };
}

export interface AskWireCallOptions<TCitation = unknown> {
  readonly userAbortSignal?: AbortSignal;
  readonly timeoutSignal?: AbortSignal;
  readonly stream?: boolean;
  readonly onProgress?: (stage: string) => void;
  readonly onCitations?: (citations: readonly TCitation[]) => void;
  readonly fetchImpl?: typeof fetch;
  readonly endpoint?: string;
}

export type AskWireCallOutcome<TResult = unknown> =
  | { readonly ok: true; readonly result: TResult }
  | { readonly ok: false; readonly failure: ClassifiedAskFailure };

async function readAskSseStream<TResult, TCitation>(
  body: ReadableStream<Uint8Array>,
  options: Pick<AskWireCallOptions<TCitation>, 'onProgress' | 'onCitations'>,
): Promise<
  | { readonly kind: 'answer'; readonly result: TResult }
  | { readonly kind: 'error'; readonly code: string }
  | { readonly kind: 'incomplete' }
> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent = 'message';
  let dataLines: string[] = [];
  let finalAnswer: TResult | null = null;
  let streamError: string | null = null;

  const flush = () => {
    if (dataLines.length === 0) {
      currentEvent = 'message';
      return;
    }
    const raw = dataLines.join('\n').trim();
    const ev = currentEvent;
    currentEvent = 'message';
    dataLines = [];
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (ev === 'stage' && typeof parsed.stage === 'string') {
        options.onProgress?.(parsed.stage);
      } else if (ev === 'citations' && Array.isArray(parsed.citations)) {
        options.onCitations?.(parsed.citations as TCitation[]);
      } else if (ev === 'answer') {
        finalAnswer = parsed as unknown as TResult;
      } else if (ev === 'error' && typeof parsed.code === 'string') {
        streamError = parsed.code;
      }
    } catch {
      // ignore malformed SSE data frame
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (line === '') {
          flush();
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''));
        }
        nl = buffer.indexOf('\n');
      }
    }
    const tail = decoder.decode();
    if (tail) buffer += tail;
    if (buffer.trim()) {
      for (const line of buffer.split('\n')) {
        const clean = line.replace(/\r$/, '');
        if (clean.startsWith('event:')) currentEvent = clean.slice(6).trim();
        else if (clean.startsWith('data:')) dataLines.push(clean.slice(5).replace(/^ /, ''));
      }
    }
    flush();
  } finally {
    reader.releaseLock();
  }

  if (streamError) {
    return { kind: 'error', code: streamError };
  }
  if (finalAnswer === null) {
    return { kind: 'incomplete' };
  }
  return { kind: 'answer', result: finalAnswer };
}

function combineSignals(
  userAbortSignal?: AbortSignal,
  timeoutSignal?: AbortSignal,
): AbortSignal | undefined {
  if (userAbortSignal && timeoutSignal) {
    return AbortSignal.any([userAbortSignal, timeoutSignal]);
  }
  return userAbortSignal ?? timeoutSignal;
}

/**
 * Executes a single POST /api/assistant/ask wire call using an immutable retry snapshot.
 * Replays the exact frozen serializedBody + Idempotency-Key, handles JSON and opt-in SSE
 * responses, and classifies every HTTP, SSE, abort, timeout, and network failure cleanly.
 */
export async function executeAskWireCall<TResult = unknown, TCitation = unknown>(
  snapshot: ImmutableAskRetryPayload,
  options: AskWireCallOptions<TCitation> = {},
): Promise<AskWireCallOutcome<TResult>> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const endpoint = options.endpoint ?? '/api/assistant/ask';
  const combinedSignal = combineSignals(options.userAbortSignal, options.timeoutSignal);

  try {
    const response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(options.stream ? { Accept: 'text/event-stream' } : {}),
        'Idempotency-Key': snapshot.idempotencyKey,
      },
      body: snapshot.serializedBody,
      ...(combinedSignal ? { signal: combinedSignal } : {}),
      cache: 'no-store',
    });

    if (!response.ok) {
      let errorCode: string | null = null;
      try {
        const errBody = (await response.json()) as { error?: { code?: unknown } } | null;
        if (errBody && typeof errBody.error?.code === 'string') {
          errorCode = errBody.error.code;
        }
      } catch {
        // Non-JSON proxy or gateway error response
      }
      const retryAfterSec = parseRetryAfterSeconds(response.headers.get('retry-after'));
      return {
        ok: false,
        failure: classifyAskFailure({
          status: response.status,
          errorCode,
          retryAfterSec,
        }),
      };
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream') && response.body) {
      const sse = await readAskSseStream<TResult, TCitation>(response.body, options);
      if (sse.kind === 'error') {
        return {
          ok: false,
          failure: classifyAskFailure({ errorCode: sse.code }),
        };
      }
      if (sse.kind === 'incomplete') {
        if (options.userAbortSignal?.aborted) {
          return { ok: false, failure: classifyAskFailure({ abortedByUser: true }) };
        }
        if (options.timeoutSignal?.aborted) {
          return { ok: false, failure: classifyAskFailure({ timedOut: true }) };
        }
        return { ok: false, failure: classifyAskFailure({ streamIncomplete: true }) };
      }
      return { ok: true, result: sse.result };
    }

    const json = (await response.json()) as TResult;
    return { ok: true, result: json };
  } catch {
    if (options.userAbortSignal?.aborted) {
      return { ok: false, failure: classifyAskFailure({ abortedByUser: true }) };
    }
    if (options.timeoutSignal?.aborted) {
      return { ok: false, failure: classifyAskFailure({ timedOut: true }) };
    }
    return { ok: false, failure: classifyAskFailure({}) };
  }
}
