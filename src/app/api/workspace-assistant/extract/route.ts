import {
  enforceAssistantRateLimitAndGate,
  requireAuthenticatedStudent,
} from '@/lib/ai/assistant-tools-auth';
import { verifySameOriginMutation } from '@/lib/ai/assistant-tools-http';
import { verifyBotIdIfHosted } from '@/lib/security/botid-server';
import { findOwnerDocumentBySha256, readAllDocumentFolders } from '@/lib/workspace/documents';
import {
  extractStagedFileContent,
  MAX_STAGED_FILE_BYTES,
  StagedFileExtractionError,
} from '@/lib/workspace-assistant/file-extractor';

export const maxDuration = 20;

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const MAX_MULTIPART_OVERHEAD_BYTES = 65_536;

export async function POST(request: Request) {
  if (!verifySameOriginMutation(request)) {
    return Response.json({ error: { code: 'csrf_origin_mismatch' } }, { status: 403, headers: NO_STORE });
  }
  const botDenied = await verifyBotIdIfHosted('workspace_assistant.extract');
  if (botDenied) return botDenied;

  // Reject obviously oversized multipart uploads BEFORE buffering formData into memory
  const contentLen = Number(request.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLen) && contentLen > MAX_STAGED_FILE_BYTES + MAX_MULTIPART_OVERHEAD_BYTES) {
    return Response.json(
      { error: { code: 'file_too_large', message: 'Choose a non-empty file up to 15 MB.' } },
      { status: 413, headers: NO_STORE },
    );
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
  const auth = await requireAuthenticatedStudent(signal);
  if ('response' in auth) return auth.response;

  const gateErr = await enforceAssistantRateLimitAndGate(auth.client, signal, {
    routeTemplate: '/api/workspace-assistant/extract',
  });
  if (gateErr) return gateErr;

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return Response.json({ error: { code: 'invalid_multipart' } }, { status: 400, headers: NO_STORE });
  }

  const entry = formData.get('file');
  if (!(entry instanceof File)) {
    return Response.json({ error: { code: 'missing_file' } }, { status: 400, headers: NO_STORE });
  }
  if (entry.size <= 0) {
    return Response.json(
      { error: { code: 'empty_file', message: 'The uploaded file is empty.' } },
      { status: 400, headers: NO_STORE },
    );
  }
  if (entry.size > MAX_STAGED_FILE_BYTES) {
    return Response.json(
      { error: { code: 'file_too_large', message: 'Choose a non-empty file up to 15 MB.' } },
      { status: 413, headers: NO_STORE },
    );
  }

  try {
    const bytes = new Uint8Array(await entry.arrayBuffer());
    const extracted = extractStagedFileContent({
      fileName: entry.name,
      mimeType: entry.type || 'application/octet-stream',
      bytes,
    });

    // Check if an identical file already exists in the owner's Documents library (read-only!)
    let duplicateMatch: {
      readonly documentId: string;
      readonly title: string;
      readonly folderPath: string;
    } | null = null;

    if (extracted.libraryCompatible) {
      const match = await findOwnerDocumentBySha256(auth.client, extracted.sha256).catch(() => null);
      if (match) {
        let folderPath = 'Documents';
        const docRow = await auth.client
          .from('library_documents')
          .select('folder_id')
          .eq('id', match.documentId)
          .maybeSingle();
        if (docRow.data?.folder_id) {
          const folders = await readAllDocumentFolders(auth.client).catch(() => []);
          const found = folders.find((f) => f.id === docRow.data!.folder_id);
          if (found) folderPath = found.path;
        }
        duplicateMatch = {
          documentId: match.documentId,
          title: match.title,
          folderPath,
        };
      }
    }

    return Response.json(
      {
        stagedFile: {
          ...extracted,
          duplicateMatch,
        },
      },
      { headers: NO_STORE },
    );
  } catch (err) {
    if (err instanceof StagedFileExtractionError) {
      return Response.json(
        { error: { code: err.code, message: err.message } },
        { status: 400, headers: NO_STORE },
      );
    }
    return Response.json(
      { error: { code: 'extraction_failed', message: 'Could not read that file.' } },
      { status: 500, headers: NO_STORE },
    );
  }
}
