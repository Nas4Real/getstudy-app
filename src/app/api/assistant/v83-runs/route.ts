import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { start } from 'workflow/api';
import { serverSupabase } from '@/lib/supabase/server';
import { getServiceRoleSupabase } from '@/lib/supabase/service';
import { requireVerifiedSession } from '@/lib/auth/session-assurance';
import { readBoundedJsonBody, verifySameOriginIfPresent } from '@/lib/ai/assistant-tools-http';
import { verifyBotIdIfHosted } from '@/lib/security/botid-server';
import {
  assertPseudonymousWorkflowPayload,
  sanitizeOpaqueReasonCode,
  WORKFLOW_START_OPTIONS,
} from '@/lib/ai/v83-durable-workflow';
import {
  V83_BASIC_MAX_REPAIRS,
  type PseudonymousV83RunInput,
} from '@/lib/ai/v83-verified-stem';
import { v83VerifiedStemWorkflow } from '@/workflows/v83-verified-stem-workflow';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

const MAX_BODY_BYTES = 16_384;
const CONV_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const IDEM_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveRuntimeEnvironment(): 'local' | 'staging' | 'production' {
  const explicit = process.env.GETSTUDY_AI_ENVIRONMENT?.trim().toLowerCase();
  if (explicit === 'local' || explicit === 'staging' || explicit === 'production') {
    return explicit;
  }
  if (process.env.VERCEL_ENV === 'production') return 'production';
  if (process.env.VERCEL_ENV === 'preview') return 'staging';
  return 'local';
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * GET /api/assistant/v83-runs?conversationId=<id>
 * Lists durable V8.3 STEM runs scoped strictly to the caller's session + conversationId,
 * with mandatory live source-authorization revalidation on every read.
 */
export async function GET(request: Request) {
  const supabase = await serverSupabase();
  const auth = await requireVerifiedSession(supabase);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.reason }, { status: auth.status, headers: NO_STORE_HEADERS });
  }

  const url = new URL(request.url);
  const conversationId = url.searchParams.get('conversationId')?.trim() ?? '';
  if (!CONV_ID_RE.test(conversationId)) {
    return NextResponse.json({ error: 'invalid_conversation_id' }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const { data, error } = await supabase.rpc('course_ai_v83_list_conversation_runs', {
    p_conversation_id: conversationId,
    p_limit: 10,
  });
  if (error) {
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }

  return NextResponse.json(
    {
      conversationId,
      runs: Array.isArray(data) ? data : [],
    },
    { status: 200, headers: NO_STORE_HEADERS },
  );
}

/**
 * POST /api/assistant/v83-runs
 * Creates or idempotently recovers a durable V8.3 Verified STEM run (`maxRepairs: 0 | 1`)
 * for multi-tab / cross-device recovery without duplicate paid dispatch.
 * Visual crop digests are strictly server-derived (never trusted from client JSON).
 */
export async function POST(request: Request) {
  if (!verifySameOriginIfPresent(request)) {
    return NextResponse.json({ error: 'forbidden_origin' }, { status: 403, headers: NO_STORE_HEADERS });
  }

  const botBlocked = await verifyBotIdIfHosted('/api/assistant/v83-runs');
  if (botBlocked) {
    return botBlocked;
  }

  const supabase = await serverSupabase();
  const auth = await requireVerifiedSession(supabase);
  if (!auth.ok || !auth.user.id) {
    return NextResponse.json({ error: auth.ok ? 'unauthorized' : auth.reason }, { status: auth.ok ? 401 : auth.status, headers: NO_STORE_HEADERS });
  }
  const ownerId = auth.user.id;

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
  const parsedBody = await readBoundedJsonBody(request, signal, MAX_BODY_BYTES);
  if (signal.aborted) {
    return NextResponse.json({ error: 'request_timeout' }, { status: 504, headers: NO_STORE_HEADERS });
  }
  if ('tooLarge' in parsedBody) {
    return NextResponse.json({ error: 'body_too_large' }, { status: 413, headers: NO_STORE_HEADERS });
  }
  if ('invalid' in parsedBody || !parsedBody.value || typeof parsedBody.value !== 'object' || Array.isArray(parsedBody.value)) {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const body = parsedBody.value as Record<string, unknown>;
  const conversationId = typeof body.conversationId === 'string' ? body.conversationId.trim() : '';
  const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  const rawSources = Array.isArray(body.sourceDocuments) ? body.sourceDocuments : [];
  const rawMaxRepairs = body.maxRepairs;
  const maxRepairs: 0 | 1 | null =
    rawMaxRepairs === undefined
      ? V83_BASIC_MAX_REPAIRS
      : rawMaxRepairs === 0 || rawMaxRepairs === 1
        ? rawMaxRepairs
        : null;

  // Hard security invariant (PR B2b): never trust client-supplied authorizedCropDigests!
  // Crop allowlists may only be derived server-side from verified sourceDocuments.
  if (body.authorizedCropDigests !== undefined) {
    if (!Array.isArray(body.authorizedCropDigests) || body.authorizedCropDigests.length > 0) {
      return NextResponse.json({ error: 'client_crop_digests_forbidden' }, { status: 400, headers: NO_STORE_HEADERS });
    }
  }

  if (!CONV_ID_RE.test(conversationId) || !IDEM_KEY_RE.test(idempotencyKey) || maxRepairs === null) {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE_HEADERS });
  }
  if (question.length < 1 || question.length > 4000) {
    return NextResponse.json({ error: 'invalid_question' }, { status: 400, headers: NO_STORE_HEADERS });
  }
  if (rawSources.length > 8) {
    return NextResponse.json({ error: 'too_many_sources' }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const sourceDocuments: Array<{ documentId: string; sourceVersion: string }> = [];
  for (const item of rawSources) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return NextResponse.json({ error: 'invalid_source_document' }, { status: 400, headers: NO_STORE_HEADERS });
    }
    const rec = item as Record<string, unknown>;
    const docId = typeof rec.documentId === 'string' ? rec.documentId.trim() : '';
    const srcVer = typeof rec.sourceVersion === 'string' ? rec.sourceVersion.trim() : '';
    if (!UUID_RE.test(docId) || srcVer.length < 1 || srcVer.length > 128) {
      return NextResponse.json({ error: 'invalid_source_document' }, { status: 400, headers: NO_STORE_HEADERS });
    }
    sourceDocuments.push({ documentId: docId, sourceVersion: srcVer });
  }

  const serviceClient = getServiceRoleSupabase();
  if (!serviceClient) {
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }

  const environment = resolveRuntimeEnvironment();
  const deploymentEpoch = Math.max(1, Number.parseInt(process.env.GETSTUDY_V83_DEPLOYMENT_EPOCH ?? '1', 10) || 1);
  const questionDigest = sha256Hex(question);
  const payloadSha256 = sha256Hex(
    JSON.stringify({
      conversationId,
      question,
      sourceDocuments,
      maxRepairs,
    }),
  );

  const { data, error } = await serviceClient.rpc('course_ai_v83_create_or_recover_run', {
    p_owner_id: ownerId,
    p_conversation_id: conversationId,
    p_environment: environment,
    p_idempotency_key: idempotencyKey,
    p_payload_sha256: payloadSha256,
    p_question_text: question,
    p_question_digest: questionDigest,
    p_source_documents: sourceDocuments,
    p_required_obligations: [
      { id: 'ob_main_correctness', kind: 'proof_step', critical: true, requiredScopes: ['semantic_coverage_v2'] },
    ],
    p_evidence_excerpts: [],
    p_representation_digest: 'v1',
    p_assumption_revision: 'v1',
    p_memory_epoch: '0',
    p_policy_epoch: '0',
    p_permission_epoch: '0',
    p_lease_epoch: '0',
    p_max_repairs: maxRepairs,
    p_deployment_epoch: deploymentEpoch,
    p_deadline_seconds: 180,
  });

  if (error || !data || typeof data !== 'object' || Array.isArray(data)) {
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }

  const resObj = data as Record<string, unknown>;
  if (typeof resObj.error === 'string') {
    const code = sanitizeOpaqueReasonCode(resObj.error, 'request_denied');
    const status =
      code === 'idempotency_payload_mismatch'
        ? 409
        : code === 'source_not_authorized'
          ? 403
          : code === 'v83_disabled' || code === 'inference_disabled' || code === 'release_posture_no_go'
            ? 503
            : 400;
    return NextResponse.json({ error: code }, { status, headers: NO_STORE_HEADERS });
  }

  const runId = typeof resObj.runId === 'string' ? resObj.runId : '';
  const recovered = resObj.recovered === true;
  let workflowRunId = typeof resObj.workflowRunId === 'string' ? resObj.workflowRunId : null;

  // Start Vercel Workflow v5 ONLY when newly created (never duplicate-start a recovered run!).
  // Keep start() and bind_run_workflow() in SEPARATE try/catch blocks so a bind failure AFTER
  // start() succeeded NEVER marks a live running workflow as failed/idle.
  if (!recovered && !workflowRunId && UUID_RE.test(runId)) {
    const wfInput: PseudonymousV83RunInput = { runId, deploymentEpoch };
    assertPseudonymousWorkflowPayload(wfInput);
    let startedWfId: string;
    try {
      const wf = await start(v83VerifiedStemWorkflow, [wfInput], WORKFLOW_START_OPTIONS);
      startedWfId = wf.runId;
    } catch {
      await serviceClient.rpc('course_ai_v83_mark_run_terminal', {
        p_run_id: runId,
        p_owner_id: ownerId,
        p_student_visible_state: 'failed',
        p_financial_state: 'idle',
        p_reason_code: 'workflow_start_failed',
      });
      return NextResponse.json({ error: 'workflow_start_failed', runId }, { status: 503, headers: NO_STORE_HEADERS });
    }
    workflowRunId = startedWfId;

    // Bind workflowRunId with 1 bounded retry; inspect { error } and never corrupt started run state.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const bindRes = await serviceClient.rpc('course_ai_v83_bind_run_workflow', {
          p_run_id: runId,
          p_workflow_run_id: startedWfId,
        });
        if (!bindRes.error) break;
      } catch {
        // Retry once on transient transport error; workflow itself remains authoritative via runId
      }
    }
  }

  return NextResponse.json(
    {
      runId,
      conversationId,
      studentVisibleState: resObj.studentVisibleState,
      financialState: resObj.financialState,
      verificationLabel: resObj.verificationLabel ?? null,
      workflowRunId,
      deadlineUtc: resObj.deadlineUtc ?? null,
      recovered,
    },
    { status: recovered ? 200 : 202, headers: NO_STORE_HEADERS },
  );
}
