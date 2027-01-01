import { serverSupabase } from '@/lib/supabase/server';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import {
  readBoundedJsonBody,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';
import { verifyBotIdIfHosted } from '@/lib/security/botid-server';
import {
  executeWorkspaceActionBatch,
  type WorkspaceMutationClient,
} from '@/lib/workspace-assistant/executor';
import { MAX_ACTIONS_PER_TURN } from '@/lib/workspace-assistant/validator';
import type { WorkspaceActionProposal } from '@/lib/workspace-assistant/types';

export const maxDuration = 25;

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const MAX_BODY_BYTES = 128 * 1024;

export async function POST(request: Request) {
  if (!verifySameOriginMutation(request)) {
    return Response.json({ error: { code: 'csrf_origin_mismatch' } }, { status: 403, headers: NO_STORE });
  }
  const botDenied = await verifyBotIdIfHosted('workspace_assistant.execute');
  if (botDenied) return botDenied;

  const client = await serverSupabase();
  const session = await requireVerifiedSession(client);
  if (!session.ok) {
    return Response.json(
      { error: { code: session.reason } },
      { status: session.status, headers: NO_STORE },
    );
  }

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

  const rawActions = Array.isArray(body.actions) ? body.actions : [];
  if (rawActions.length === 0 || rawActions.length > MAX_ACTIONS_PER_TURN) {
    return Response.json(
      { error: { code: 'invalid_actions', message: `Provide between 1 and ${MAX_ACTIONS_PER_TURN} confirmed actions.` } },
      { status: 400, headers: NO_STORE },
    );
  }

  const actions: WorkspaceActionProposal[] = [];
  for (const item of rawActions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return Response.json({ error: { code: 'invalid_action_item' } }, { status: 400, headers: NO_STORE });
    }
    const a = item as Record<string, unknown>;
    if (
      typeof a.id !== 'string' ||
      typeof a.kind !== 'string' ||
      typeof a.summary !== 'string' ||
      !a.payload ||
      typeof a.payload !== 'object' ||
      Array.isArray(a.payload)
    ) {
      return Response.json({ error: { code: 'invalid_action_item' } }, { status: 400, headers: NO_STORE });
    }
    actions.push({
      id: a.id,
      kind: a.kind as WorkspaceActionProposal['kind'],
      refId: typeof a.refId === 'string' ? a.refId : null,
      summary: a.summary,
      destructive: a.destructive === true,
      payload: a.payload as Record<string, unknown>,
    });
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const sanitizeRefMap = (raw: unknown): Record<string, string> | undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === 'string' && UUID_RE.test(v.trim()) && /^[a-zA-Z0-9_-]{2,48}$/.test(k)) {
        clean[k] = v.trim();
      }
    }
    return clean;
  };
  const preResolvedSubjectRefs = sanitizeRefMap(body.resolvedSubjectRefs);
  const preResolvedFolderRefs = sanitizeRefMap(body.resolvedFolderRefs);

  try {
    const execution = await executeWorkspaceActionBatch(
      client as unknown as WorkspaceMutationClient,
      actions,
      {
        subjectRefs: preResolvedSubjectRefs,
        folderRefs: preResolvedFolderRefs,
      },
    );
    return Response.json({ execution }, { headers: NO_STORE });
  } catch {
    return Response.json(
      { error: { code: 'execution_failed', message: 'Could not apply the confirmed changes.' } },
      { status: 500, headers: NO_STORE },
    );
  }
}
