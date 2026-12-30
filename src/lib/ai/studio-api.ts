import { logServerEvent } from '../observability.ts';
import { requireVerifiedSession } from '../auth/session-assurance.ts';
import { handleAnalyticsStudioAction } from './studio/analytics-handlers.ts';
import { handleConfigStudioAction } from './studio/config-handlers.ts';
import { handleGovernanceStudioAction } from './studio/governance-handlers.ts';
import { handleOpsStudioAction } from './studio/ops-handlers.ts';
import { handleQualifyEndpointAction, type QualifyEndpointDeps } from './studio/qualify-handler.ts';
import {
  formatAccountUsageExportCsv,
  formatAuditExportCsv,
  isMutation,
  jsonNoStore,
  resolveExpectedOrigin,
  type AccountUsageExportItem,
  type AdminStudioAction,
  type AuditExportRow,
  type StudioHandlerContext,
  type StudioRpcClient,
} from './studio/shared.ts';

export {
  formatAccountUsageExportCsv,
  formatAuditExportCsv,
  type AccountUsageExportItem,
  type AdminStudioAction,
  type AuditExportRow,
  type StudioRpcClient,
};

function dispatchStudioAction(
  ctx: StudioHandlerContext,
  action: AdminStudioAction,
  qualifyDeps?: QualifyEndpointDeps,
): Promise<Response> {
  switch (action.kind) {
    case 'list_revisions':
    case 'create_draft':
    case 'update_draft':
    case 'validate_draft':
    case 'publish_revision':
    case 'rollback_config':
    case 'set_emergency_control':
    case 'audit_export':
      return handleConfigStudioAction(ctx, action);
    case 'upsert_endpoint':
    case 'set_endpoint_status':
    case 'set_budget_policy':
    case 'list_uncertain_attempts':
    case 'reconcile_attempt':
      return handleOpsStudioAction(ctx, action);
    case 'qualify_endpoint':
      return handleQualifyEndpointAction(ctx, qualifyDeps);
    case 'list_release_governance':
    case 'record_evaluation_run':
    case 'record_release_approval':
    case 'set_release_posture':
    case 'set_canary_account':
      return handleGovernanceStudioAction(ctx, action);
    case 'get_analytics_summary':
    case 'get_stage_metrics_summary':
    case 'list_canary_traces':
    case 'clear_canary_traces':
    case 'list_account_usage':
    case 'export_account_usage_csv':
    case 'get_account_usage_detail':
    case 'set_account_quota':
      return handleAnalyticsStudioAction(ctx, action);
  }
}

export async function handleAdminStudioApi(
  request: Request,
  action: AdminStudioAction,
  getClient: (signal: AbortSignal) => Promise<StudioRpcClient>,
  onError?: (error: unknown) => void,
  options?: { readonly qualifyDeps?: QualifyEndpointDeps; readonly timeoutMs?: number },
): Promise<Response> {
  const startedAt = performance.now();
  const effectiveTimeoutMs =
    typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 1000
      ? Math.floor(options.timeoutMs)
      : action.kind === 'qualify_endpoint'
        ? 50_000
        : 5_000;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(effectiveTimeoutMs)]);
  try {
    const supabase = await getClient(signal);
    const session = await requireVerifiedSession(supabase, { signal });
    if (!session.ok) {
      return jsonNoStore(404, { error: 'not_found' });
    }

    // Step 1: Verify live admin membership BEFORE any origin/content-type/body check (ADM-01: zero route oracle).
    const { data: actorData, error: actorError } = await supabase.rpc('course_ai_admin_actor');
    if (
      actorError ||
      !actorData ||
      typeof actorData !== 'object' ||
      Array.isArray(actorData) ||
      typeof (actorData as { role?: unknown }).role !== 'string'
    ) {
      return jsonNoStore(404, { error: 'not_found' });
    }
    const actorRole = (actorData as { role: string }).role;

    // Step 2: Strict same-origin CSRF defense for authenticated admins (ALL routes, reverse-proxy safe).
    const fetchSite = request.headers.get('sec-fetch-site');
    if (fetchSite !== null && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return jsonNoStore(403, { error: 'invalid_origin' });
    }
    const url = new URL(request.url);
    const expectedOrigin = resolveExpectedOrigin(request, url);
    if (!expectedOrigin) {
      return jsonNoStore(403, { error: 'invalid_origin' });
    }
    const originHeader = request.headers.get('origin');
    if (isMutation(action.kind)) {
      if (!originHeader || originHeader !== expectedOrigin) {
        return jsonNoStore(403, { error: 'invalid_origin' });
      }
    } else if (originHeader !== null && originHeader !== expectedOrigin) {
      return jsonNoStore(403, { error: 'invalid_origin' });
    }

    // Step 3: Domain handler dispatch with role check, strict validation, and audited SQL RPC execution.
    const response = await dispatchStudioAction(
      { request, url, signal, supabase, actorRole },
      action,
      options?.qualifyDeps,
    );
    logServerEvent({
      level: response.status >= 500 ? 'error' : 'info',
      scope: 'ai.studio',
      event: action.kind,
      status: response.status,
      durationMs: performance.now() - startedAt,
      outcome:
        response.status < 400
          ? 'ok'
          : response.status === 403 || response.status === 404
            ? 'denied'
            : response.status >= 500
              ? 'error'
              : 'invalid',
    });
    return response;
  } catch (err) {
    if (!signal.aborted && onError) {
      try {
        onError(err);
      } catch {
        // Telemetry hook errors must never alter the zero-oracle response.
      }
    }
    logServerEvent({
      level: 'error',
      scope: 'ai.studio',
      event: action.kind,
      status: 404,
      durationMs: performance.now() - startedAt,
      outcome: signal.aborted ? 'aborted' : 'error',
      errorCode: signal.aborted ? 'request_aborted' : 'unhandled_exception',
    });
    return jsonNoStore(404, { error: 'not_found' });
  }
}
