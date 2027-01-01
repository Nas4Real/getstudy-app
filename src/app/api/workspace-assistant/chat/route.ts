import { randomUUID } from 'node:crypto';
import {
  enforceAssistantRateLimitAndGate,
  requireAuthenticatedStudent,
} from '@/lib/ai/assistant-tools-auth';
import {
  readBoundedJsonBody,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';
import { verifyBotIdIfHosted } from '@/lib/security/botid-server';
import {
  buildUiSnapshotCard,
  loadWorkspaceLiveSnapshot,
} from '@/lib/workspace-assistant/workspace-snapshot';
import { buildWorkspaceExportFile } from '@/lib/workspace-assistant/file-exporter';
import { runWorkspaceAssistantTurn } from '@/lib/workspace-assistant/llm-engine';
import type { WorkspaceChatHistoryTurn } from '@/lib/workspace-assistant/prompt';
import type { StagedExtractionWarning, StagedStructuredKind } from '@/lib/workspace-assistant/file-extractor';
import { MAX_EXTRACTED_TEXT_CHARS } from '@/lib/workspace-assistant/file-extractor';

export const maxDuration = 60;

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const MAX_BODY_BYTES = 220 * 1024;
const MAX_STAGED_FILES_PER_TURN = 5;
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

interface ParsedStagedFile {
  readonly fileId?: string;
  readonly fileName: string;
  readonly structuredKind: StagedStructuredKind;
  readonly libraryCompatible: boolean;
  readonly extractedText: string;
  readonly summaryHint: string;
  readonly extractionWarning: StagedExtractionWarning;
  readonly duplicateFolderPath: string | null;
  readonly duplicateDocumentId: string | null;
}

function parseStagedFileInput(raw: unknown): ParsedStagedFile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sf = raw as Record<string, unknown>;
  const fileName = typeof sf.fileName === 'string' ? sf.fileName.trim().slice(0, 240) : '';
  if (!fileName) return null;
  const structuredKind =
    typeof sf.structuredKind === 'string' && ALLOWED_STRUCTURED_KINDS.has(sf.structuredKind)
      ? (sf.structuredKind as StagedStructuredKind)
      : 'text';
  return {
    fileId: typeof sf.fileId === 'string' && sf.fileId.trim() ? sf.fileId.trim().slice(0, 64) : undefined,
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

export async function POST(request: Request) {
  if (!verifySameOriginMutation(request)) {
    return Response.json({ error: { code: 'csrf_origin_mismatch' } }, { status: 403, headers: NO_STORE });
  }
  const botDenied = await verifyBotIdIfHosted('workspace_assistant.chat');
  if (botDenied) return botDenied;

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
  const auth = await requireAuthenticatedStudent(signal);
  if ('response' in auth) return auth.response;

  const gateErr = await enforceAssistantRateLimitAndGate(auth.client, signal, {
    routeTemplate: '/api/workspace-assistant/chat',
  });
  if (gateErr) return gateErr;

  const parsedBody = await readBoundedJsonBody(request, signal, MAX_BODY_BYTES);
  if (signal.aborted) {
    return Response.json({ error: { code: 'request_timeout' } }, { status: 504, headers: NO_STORE });
  }
  if ('tooLarge' in parsedBody) {
    return Response.json(
      {
        error: {
          code: 'body_too_large',
          message: 'Your message and attached files are too large for one request. Detach a file or shorten the message.',
          retryable: false,
        },
      },
      { status: 413, headers: NO_STORE },
    );
  }
  if (
    'invalid' in parsedBody ||
    !parsedBody.value ||
    typeof parsedBody.value !== 'object' ||
    Array.isArray(parsedBody.value)
  ) {
    return Response.json({ error: { code: 'invalid_json' } }, { status: 400, headers: NO_STORE });
  }
  const body = parsedBody.value as Record<string, unknown>;

  const message = typeof body.message === 'string' ? body.message.trim().slice(0, 8000) : '';
  const timeZone = typeof body.timeZone === 'string' && body.timeZone.trim() ? body.timeZone.trim().slice(0, 80) : 'UTC';
  const conversationId =
    typeof body.conversationId === 'string' && body.conversationId.trim() ? body.conversationId.trim().slice(0, 80) : null;
  const idempotencyKey =
    typeof body.idempotencyKey === 'string' && /^[A-Za-z0-9._:-]{8,116}$/.test(body.idempotencyKey.trim())
      ? body.idempotencyKey.trim()
      : randomUUID();

  const rawHistory = Array.isArray(body.history) ? body.history : [];
  const fullHistory: WorkspaceChatHistoryTurn[] = rawHistory
    .slice(-60)
    .map((item): WorkspaceChatHistoryTurn | null => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const r = item as Record<string, unknown>;
      if (r.role !== 'user' && r.role !== 'assistant') return null;
      if (typeof r.text !== 'string' || !r.text.trim()) return null;
      return { role: r.role, text: r.text.trim().slice(0, 1000) };
    })
    .filter((h): h is WorkspaceChatHistoryTurn => h !== null);
  const llmHistory = fullHistory.slice(-24);

  const stagedFiles: ParsedStagedFile[] = [];
  if (Array.isArray(body.stagedFiles)) {
    for (const rawItem of body.stagedFiles.slice(0, MAX_STAGED_FILES_PER_TURN)) {
      const parsed = parseStagedFileInput(rawItem);
      if (parsed) stagedFiles.push(parsed);
    }
  } else if (body.stagedFile) {
    const single = parseStagedFileInput(body.stagedFile);
    if (single) stagedFiles.push(single);
  }

  if (!message && stagedFiles.length === 0) {
    return Response.json(
      { error: { code: 'empty_message', message: 'Type a message or attach a file.' } },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const fullName =
      typeof auth.user.user_metadata?.full_name === 'string' && auth.user.user_metadata.full_name.trim()
        ? auth.user.user_metadata.full_name.trim()
        : null;
    const metaName =
      typeof auth.user.user_metadata?.name === 'string' && auth.user.user_metadata.name.trim()
        ? auth.user.user_metadata.name.trim()
        : null;
    const studentName = (fullName ?? metaName)?.slice(0, 80) ?? null;
    const snapshot = await loadWorkspaceLiveSnapshot(auth.client, timeZone, new Date(), studentName);
    const defaultPrompt =
      stagedFiles.length === 1
        ? `I uploaded "${stagedFiles[0]!.fileName}". Understand it and suggest the best actions or folder to organize it.`
        : `I uploaded ${stagedFiles.length} files (${stagedFiles.map((f) => `"${f.fileName}"`).join(', ')}). Understand them and suggest the best actions or folders to organize them.`;

    const result = await runWorkspaceAssistantTurn({
      userId: auth.user.id,
      conversationId,
      message: message || defaultPrompt,
      history: llmHistory,
      snapshot,
      stagedFiles,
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
    const generatedFile = result.turn.exportSpec
      ? buildWorkspaceExportFile(result.turn.exportSpec, snapshot, fullHistory, message || undefined)
      : null;

    // Never expose internal modelRevision / endpointId / provider / token counts to student clients
    // (full telemetry is already persisted server-side in course_ai.canary_debug_traces).
    return Response.json(
      {
        reply: result.turn.reply,
        snapshot: uiSnapshot,
        generatedFile,
        actions: result.turn.actions,
        warnings: result.turn.warnings,
        folders: snapshot.folders,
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
