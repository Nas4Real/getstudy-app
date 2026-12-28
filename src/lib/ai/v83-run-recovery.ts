import type { V83VerificationLabel } from './tutor-types.ts';

/**
 * PR B2a — Client-Side Cross-Tab / Cross-Device Durable Run Recovery &
 * Strict Conversation-Switch Isolation Guard (Master Plan v2.1 — Refinement #7).
 *
 * Guarantees:
 *   1. Switching conversations immediately increments the guard epoch and updates
 *      `activeConversationId`; any in-flight poll or recovery response from a previous
 *      conversation is deterministically dropped and NEVER injects answers/citations
 *      into the newly selected conversation.
 *   2. Cross-tab / cross-device recovery (e.g. start on laptop -> close -> open on phone)
 *      produces a deterministic idempotency key and deduplicates recovered runs by `runId`
 *      so zero duplicate paid requests or duplicate assistant messages are created.
 *   3. Runs whose source authorization was revoked (`sourceAuthorized === false`) never
 *      render cached/redacted blocks.
 */

export type V83StudentVisibleState =
  | 'queued'
  | 'solving'
  | 'checking'
  | 'critiquing'
  | 'published'
  | 'cancelled'
  | 'failed'
  | 'expired';

export interface V83StudentRunSnapshot {
  readonly runId: string;
  readonly conversationId: string;
  readonly idempotencyKey?: string;
  readonly studentVisibleState: V83StudentVisibleState;
  readonly financialState: string;
  readonly verificationLabel: V83VerificationLabel | null;
  readonly sourceAuthorized: boolean;
  readonly redactedReason: string | null;
  readonly publishedRevisionId: string | null;
  readonly answerDigest: string | null;
  readonly blocks: readonly {
    readonly blockId?: string;
    readonly type: string;
    readonly provenance?: string;
    readonly content?: string;
  }[] | null;
  readonly deadlineUtc?: string | null;
  readonly createdAt?: string | null;
  readonly updatedAt?: string | null;
}

export interface V83ConversationGuardSnapshot {
  readonly conversationId: string | null;
  readonly epoch: number;
}

export class V83ConversationRunGuard {
  private activeConversationId: string | null = null;
  private epoch = 0;

  selectConversation(conversationId: string | null): V83ConversationGuardSnapshot {
    const normalized = conversationId && conversationId.trim() ? conversationId.trim() : null;
    if (normalized !== this.activeConversationId) {
      this.activeConversationId = normalized;
      this.epoch += 1;
    }
    return { conversationId: this.activeConversationId, epoch: this.epoch };
  }

  capture(): V83ConversationGuardSnapshot {
    return { conversationId: this.activeConversationId, epoch: this.epoch };
  }

  /**
   * Returns ONLY runs belonging to the CURRENT active conversation AND matching the
   * exact capture epoch (blocking late poll responses after a conversation switch!).
   */
  acceptRuns(
    captured: V83ConversationGuardSnapshot,
    runs: readonly V83StudentRunSnapshot[],
  ): readonly V83StudentRunSnapshot[] | null {
    if (
      captured.epoch !== this.epoch ||
      !this.activeConversationId ||
      captured.conversationId !== this.activeConversationId
    ) {
      return null;
    }
    return runs.filter((r) => r && r.conversationId === this.activeConversationId);
  }
}

export function isV83RunInFlight(state: V83StudentVisibleState): boolean {
  return state === 'queued' || state === 'solving' || state === 'checking' || state === 'critiquing';
}

export function canRenderPublishedV83Run(
  run: V83StudentRunSnapshot,
  activeConversationId: string | null,
  alreadyAppliedRunIds: ReadonlySet<string>,
): boolean {
  if (!activeConversationId || run.conversationId !== activeConversationId) return false;
  if (alreadyAppliedRunIds.has(run.runId)) return false;
  if (run.studentVisibleState !== 'published') return false;
  if (run.sourceAuthorized !== true) return false;
  if (!Array.isArray(run.blocks) || run.blocks.length === 0) return false;
  return true;
}

/**
 * Deterministic cross-tab / cross-device idempotency key (zero Node crypto dependency
 * so it runs identically in browsers and Node tests).
 */
export function buildDurableRunRecoveryKey(
  conversationId: string,
  question: string,
  sourceDocumentIds: readonly string[],
): string {
  const canonical = JSON.stringify({
    c: conversationId.trim(),
    q: question.trim().replace(/\s+/g, ' '),
    s: [...sourceDocumentIds].sort(),
  });
  // Dual 64-bit FNV-1a hex fingerprint -> bounded safe ASCII key (<= 64 chars)
  let h1 = BigInt('0xcbf29ce484222325');
  let h2 = BigInt('0x84222325cbf29ce4');
  const prime = BigInt('0x100000001b3');
  const mask = BigInt('0xffffffffffffffff');
  for (let i = 0; i < canonical.length; i += 1) {
    const code = BigInt(canonical.charCodeAt(i));
    h1 = ((h1 ^ code) * prime) & mask;
    h2 = ((h2 ^ (code + BigInt(i + 1))) * prime) & mask;
  }
  const hex = h1.toString(16).padStart(16, '0') + h2.toString(16).padStart(16, '0');
  return `v83r-${hex}`;
}

export function formatV83RunProgressLabel(state: V83StudentVisibleState): string {
  switch (state) {
    case 'queued':
      return 'Queued for verified STEM solving…';
    case 'solving':
      return 'Solving STEM problem…';
    case 'checking':
      return 'Running bounded mathematical checks…';
    case 'critiquing':
      return 'Running independent verification critic…';
    case 'published':
      return 'Verified answer ready';
    case 'cancelled':
      return 'Verification run cancelled';
    case 'expired':
      return 'Verification run timed out';
    case 'failed':
    default:
      return 'Verification could not complete';
  }
}
