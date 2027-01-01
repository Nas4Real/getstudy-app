import { randomUUID } from 'node:crypto';
import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import {
  readBoundedJsonBody,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';
import { verifyBotIdIfHosted } from '@/lib/security/botid-server';
import {
  buildUiSnapshotCard,
  loadWorkspaceLiveSnapshot,
} from '@/lib/workspace-assistant/workspace-snapshot';
import { runWorkspaceAssistantTurn } from '@/lib/workspace-assistant/llm-engine';
import type { WorkspaceChatHistoryTurn } from '@/lib/workspace-assistant/prompt';
import type { StagedExtractionWarning, StagedStructuredKind } from '@/lib/workspace-assistant/file-extractor';
import { MAX_EXTRACTED_TEXT_CHARS } from '@/lib/workspace-assistant/file-extractor';

export const maxDuration = 45;

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const MAX_BODY_BYTES = 120 * 1024;
const ALLOWED_STRUCTURED_KINDS = new Set<string>([
  'json',
  'csv',
  'icalendar',
  'docx',
  'xlsx',
  'pptx',
  'pdf',
  'text',
  'image',
]);

export async function POST(request: Request) {
  if (!verifySameOriginMutation(request)) {
    return Response.json({ error: { code: 'csrf_origin_mismatch' } }, { status: 403, headers: NO_STORE });
  }
  const botDenied = await verifyBotIdIfHosted('workspace_assistant.chat');
  if (botDenied) return botDenied;

  const client = await serverSupabase();
  const session = await requireVerifiedSession(client);
  if (!session.ok) {
    return Response.json(
      { error: { code: session.reason } },
      { status: session.status, headers: NO_STORE },
    );
  }
  if (!session.user.id) {
    return Response.json({ error: { code: 'sign_in_required' } }, { status: 401, headers: NO_STORE });
  }
  const userId = session.user.id;

  const bodySignal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
  const parsedBody = await readBoundedJsonBody(request, bodySignal, MAX_BODY_BYTES);
  if (bodySignal.aborted) {
    return Response.json({ error: { code: 'request_timeout' } }, { status: 504, headers: NO_STORE });
  }
  if ('tooLarge' in parsedBody) {
    return Response.json({ error: { code: 'body_too_large' } }, { status: 413, headers: NO_STORE });
  }
  if ('invalid' in parsedBody || !parsedBody.value || typeof parsedBody.value !== 'object' || Array.isArray(parsedBody.value)) {
    return Response.json({ error: { code: 'invalid_json' } }, { status: 400, headers: NO_STORE });
  }
  const body = parsedBody.value as Record<string, unknown>;

  const message = typeof body.message === 'string' ? body.message.trim().slice(0, 2000) : '';
  const timeZone = typeof body.timeZone === 'string' && body.timeZone.trim() ? body.timeZone.trim().slice(0, 80) : 'UTC';
  const conversationId =
    typeof body.conversationId === 'string' && body.conversationId.trim() ? body.conversationId.trim().slice(0, 80) : null;
  const idempotencyKey =
    typeof body.idempotencyKey === 'string' && /^[A-Za-z0-9._:-]{8,128}$/.test(body.idempotencyKey.trim())
      ? body.idempotencyKey.trim()
      : randomUUID();

  const rawHistory = Array.isArray(body.history) ? body.history : [];
  const history: WorkspaceChatHistoryTurn[] = rawHistory
    .slice(-8)
    .map((item): WorkspaceChatHistoryTurn | null => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const r = item as Record<string, unknown>;
      if (r.role !== 'user' && r.role !== 'assistant') return null;
      if (typeof r.text !== 'string' || !r.text.trim()) return null;
      return { role: r.role, text: r.text.trim().slice(0, 800) };
    })
    .filter((h): h is WorkspaceChatHistoryTurn => h !== null);

  let stagedFile: {
    readonly fileName: string;
    readonly structuredKind: StagedStructuredKind;
    readonly libraryCompatible: boolean;
    readonly extractedText: string;
    readonly summaryHint: string;
    readonly extractionWarning: StagedExtractionWarning;
    readonly duplicateFolderPath: string | null;
    readonly duplicateDocumentId: string | null;
  } | null = null;

  if (body.stagedFile && typeof body.stagedFile === 'object' && !Array.isArray(body.stagedFile)) {
    const sf = body.stagedFile as Record<string, unknown>;
    const fileName = typeof sf.fileName === 'string' ? sf.fileName.trim().slice(0, 240) : '';
    const structuredKind =
      typeof sf.structuredKind === 'string' && ALLOWED_STRUCTURED_KINDS.has(sf.structuredKind)
        ? (sf.structuredKind as StagedStructuredKind)
        : 'text';
    if (fileName) {
      stagedFile = {
        fileName,
        structuredKind,
        libraryCompatible: sf.libraryCompatible === true,
        extractedText:
          typeof sf.extractedText === 'string' ? sf.extractedText.slice(0, MAX_EXTRACTED_TEXT_CHARS + 64) : '',
        summaryHint: typeof sf.summaryHint === 'string' ? sf.summaryHint.slice(0, 200) : '',
        extractionWarning:
          typeof sf.extractionWarning === 'string' ? (sf.extractionWarning as StagedExtractionWarning) : null,
        duplicateFolderPath:
          typeof sf.duplicateFolderPath === 'string' && sf.duplicateFolderPath.trim()
            ? sf.duplicateFolderPath.trim().slice(0, 240)
            : null,
        duplicateDocumentId:
          typeof sf.duplicateDocumentId === 'string' && sf.duplicateDocumentId.trim()
            ? sf.duplicateDocumentId.trim().slice(0, 64)
            : null,
      };
    }
  }

  if (!message && !stagedFile) {
    return Response.json(
      { error: { code: 'empty_message', message: 'Type a message or attach a file.' } },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const snapshot = await loadWorkspaceLiveSnapshot(client, timeZone);
    const result = await runWorkspaceAssistantTurn({
      userId,
      conversationId,
      message: message || `I uploaded "${stagedFile!.fileName}". Understand it and suggest the best actions or folder to organize it.`,
      history,
      snapshot,
      stagedFile,
      idempotencyKey,
    });

    if (!result.ok) {
      return Response.json(
        {
          error: {
            code: result.errorCode,
            message: result.message,
            retryable: result.retryable,
            correlationId: result.correlationId,
          },
        },
        { status: result.errorCode === 'budget_limit' ? 402 : result.retryable ? 503 : 400, headers: NO_STORE },
      );
    }

    const uiSnapshot = buildUiSnapshotCard(snapshot, result.turn.snapshotKind);

    return Response.json(
      {
        reply: result.turn.reply,
        snapshot: uiSnapshot,
        actions: result.turn.actions,
        warnings: result.turn.warnings,
        modelMeta: result.modelMeta,
        correlationId: result.correlationId,
      },
      { headers: NO_STORE },
    );
  } catch {
    return Response.json(
      { error: { code: 'internal_error', message: 'Something went wrong while processing your request.', retryable: true } },
      { status: 500, headers: NO_STORE },
    );
  }
}
