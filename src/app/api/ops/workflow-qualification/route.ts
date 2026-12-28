import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { start } from 'workflow/api';
import { readBoundedJsonBody } from '@/lib/ai/assistant-tools-http';
import {
  assertPseudonymousWorkflowPayload,
  WORKFLOW_START_OPTIONS,
  WORKFLOW_TARGET_REGION,
  WorkflowPrivacyViolationError,
  type PseudonymousWorkflowStageInput,
} from '@/lib/ai/v83-durable-workflow';
import { v83QualificationWorkflow } from '@/workflows/v83-qualification-workflow';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const MAX_BODY_BYTES = 4096;
const MAX_DEPLOYMENT_EPOCH = 1_000_000;

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function constantTimeBearerEquals(provided: string | null, expectedSecret: string): boolean {
  if (!provided) return false;
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(`Bearer ${expectedSecret}`, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/**
 * Strictly gated internal PR B0 Workflow qualification entrypoint.
 * - Fails closed with 404 unless BOTH `GETSTUDY_WORKFLOW_QUALIFICATION_ENABLED=1`
 *   AND `Authorization: Bearer $CRON_SECRET` (>= 16 chars) match in constant time.
 * - Allows `withWorkflow()` to statically discover `v83QualificationWorkflow` during build.
 * - Never accepts student content or dispatches paid AI providers.
 */
export async function POST(request: Request) {
  const enabled = process.env.GETSTUDY_WORKFLOW_QUALIFICATION_ENABLED?.trim() === '1';
  const secret = process.env.CRON_SECRET?.trim() ?? '';
  if (!enabled || secret.length < 16 || !constantTimeBearerEquals(request.headers.get('authorization'), secret)) {
    return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
  }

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

  const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
  const rawEpoch = body.deploymentEpoch;
  let deploymentEpoch = 1;
  if (rawEpoch !== undefined) {
    if (
      typeof rawEpoch !== 'number' ||
      !Number.isSafeInteger(rawEpoch) ||
      rawEpoch < 1 ||
      rawEpoch > MAX_DEPLOYMENT_EPOCH
    ) {
      return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE_HEADERS });
    }
    deploymentEpoch = rawEpoch;
  }
  if (!UUID_RE.test(runId)) {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE_HEADERS });
  }

  const payload: PseudonymousWorkflowStageInput = {
    runId,
    stageName: 'qualification_probe',
    repairGen: 0,
    deploymentEpoch,
  };
  try {
    assertPseudonymousWorkflowPayload(payload);
  } catch (err) {
    if (err instanceof WorkflowPrivacyViolationError) {
      return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers: NO_STORE_HEADERS });
    }
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }

  try {
    const wfRun = await start(v83QualificationWorkflow, [payload], WORKFLOW_START_OPTIONS);
    return NextResponse.json(
      {
        started: true,
        runId,
        workflowRunId: wfRun.runId,
        region: WORKFLOW_TARGET_REGION,
        experimentalRetention: WORKFLOW_START_OPTIONS.experimental_retention,
      },
      { status: 202, headers: NO_STORE_HEADERS },
    );
  } catch {
    return NextResponse.json({ error: 'temporarily_unavailable' }, { status: 503, headers: NO_STORE_HEADERS });
  }
}
