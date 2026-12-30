import { canRolePerform } from '../studio.ts';
import {
  NO_STORE_HEADERS,
  PERIOD_KEY_RE,
  formatAccountUsageExportCsv,
  isCanonicalUuid,
  isSafeIntRange,
  isTrimmedString,
  isValidIsoTimestamptz,
  jsonNoStore,
  mapRpcResponse,
  parseStrictPositiveIntParam,
  readBoundedJsonBody,
  requireEmptyBody,
  requiredPermissionFor,
  type AccountUsageExportItem,
  type AdminStudioAction,
  type StudioHandlerContext,
} from './shared.ts';

export type AnalyticsStudioAction = Extract<
  AdminStudioAction,
  {
    kind:
      | 'get_analytics_summary'
      | 'get_stage_metrics_summary'
      | 'list_canary_traces'
      | 'clear_canary_traces'
      | 'list_account_usage'
      | 'export_account_usage_csv'
      | 'get_account_usage_detail'
      | 'set_account_quota';
  }
>;

export async function handleAnalyticsStudioAction(
  ctx: StudioHandlerContext,
  action: AnalyticsStudioAction,
): Promise<Response> {
  const { request, url, signal, supabase, actorRole } = ctx;

  switch (action.kind) {
    case 'get_analytics_summary': {
      if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      const rawPeriod = url.searchParams.get('period');
      const periodKey = rawPeriod === null || rawPeriod === '' ? null : rawPeriod;
      if (periodKey !== null && !PERIOD_KEY_RE.test(periodKey)) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const { data, error } = await supabase.rpc('course_ai_admin_get_analytics_summary', {
        p_period_key: periodKey,
      });
      return mapRpcResponse(data, error, 200);
    }

    case 'get_stage_metrics_summary': {
      if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      const windowDays = parseStrictPositiveIntParam(url.searchParams.get('windowDays'), 30, 1, 90);
      if (windowDays === null) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const { data, error } = await supabase.rpc('course_ai_admin_stage_metrics_summary', {
        p_window_days: windowDays,
      });
      return mapRpcResponse(data, error, 200);
    }

    case 'list_canary_traces': {
      if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      const limit = parseStrictPositiveIntParam(url.searchParams.get('limit'), 50, 1, 100);
      if (limit === null) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const rawOutcome = url.searchParams.get('outcome')?.trim() ?? '';
      const outcome = rawOutcome === '' || rawOutcome === 'all' ? null : rawOutcome;
      if (outcome !== null && !['ok', 'fallback', 'denied', 'error'].includes(outcome)) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const rawSearch = url.searchParams.get('search')?.trim() ?? '';
      if (rawSearch.length > 120) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const { data, error } = await supabase.rpc('course_ai_admin_list_canary_traces', {
        p_limit: limit,
        p_outcome: outcome,
        p_search: rawSearch === '' ? null : rawSearch,
      });
      return mapRpcResponse(data, error, 200);
    }

    case 'clear_canary_traces': {
      if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      const parsed = await readBoundedJsonBody(request, signal);
      if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
      const rawReason = parsed.value.reason;
      const reason =
        typeof rawReason === 'string' && rawReason.trim().length > 0
          ? rawReason.trim().slice(0, 500)
          : 'Cleared canary debug traces from Admin Studio';
      const { data, error } = await supabase.rpc('course_ai_admin_clear_canary_traces', {
        p_reason: reason,
      });
      return mapRpcResponse(data, error, 200);
    }

    case 'list_account_usage': {
      if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      const parsed = await readBoundedJsonBody(request, signal);
      if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
      const { periodKey: rawPeriod, limit: rawLimit, after: rawAfter } = parsed.value;
      const periodKey = rawPeriod === undefined || rawPeriod === null || rawPeriod === '' ? null : rawPeriod;
      const limit = rawLimit === undefined ? 25 : rawLimit;
      const after = rawAfter === undefined || rawAfter === null || rawAfter === '' ? null : rawAfter;
      if (
        (periodKey !== null && (typeof periodKey !== 'string' || !PERIOD_KEY_RE.test(periodKey))) ||
        !isSafeIntRange(limit, 1, 100) ||
        (after !== null && !isCanonicalUuid(after))
      ) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const { data, error } = await supabase.rpc('course_ai_admin_list_account_usage', {
        p_period_key: periodKey,
        p_limit: limit,
        p_after: after,
      });
      return mapRpcResponse(data, error, 200);
    }

    case 'export_account_usage_csv': {
      if (
        !canRolePerform(actorRole, 'ai.usage.export') ||
        !canRolePerform(actorRole, 'ai.usage.account.read')
      ) {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      const emptyCheck = await requireEmptyBody(request, signal);
      if (!emptyCheck.ok) {
        return jsonNoStore(emptyCheck.status, { error: emptyCheck.error });
      }
      const rawPeriod = url.searchParams.get('period');
      const periodKey = rawPeriod === null || rawPeriod === '' ? null : rawPeriod;
      if (periodKey !== null && !PERIOD_KEY_RE.test(periodKey)) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const limit = parseStrictPositiveIntParam(url.searchParams.get('limit'), 100, 1, 100);
      if (limit === null) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const { data, error } = await supabase.rpc('course_ai_admin_list_account_usage', {
        p_period_key: periodKey,
        p_limit: limit,
        p_after: null,
      });
      if (error) {
        return jsonNoStore(503, { error: 'temporarily_unavailable' });
      }
      if (data === null || data === undefined) {
        return jsonNoStore(404, { error: 'not_found' });
      }
      if (typeof data !== 'object' || Array.isArray(data)) {
        return jsonNoStore(503, { error: 'temporarily_unavailable' });
      }
      const record = data as Record<string, unknown>;
      if (typeof record.error === 'string') {
        return mapRpcResponse(record, null, 200);
      }
      const resolvedPeriod =
        typeof record.periodKey === 'string' && PERIOD_KEY_RE.test(record.periodKey)
          ? record.periodKey
          : 'current';
      const asOf = typeof record.asOf === 'string' ? record.asOf : '';
      const items = Array.isArray(record.items) ? (record.items as AccountUsageExportItem[]) : [];
      const csv = formatAccountUsageExportCsv(resolvedPeriod, asOf, items);
      return new Response(csv, {
        status: 200,
        headers: {
          ...NO_STORE_HEADERS,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="getstudy-ai-usage-${resolvedPeriod}.csv"`,
        },
      });
    }

    case 'get_account_usage_detail': {
      if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      if (!isCanonicalUuid(action.accountId)) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const parsed = await readBoundedJsonBody(request, signal);
      if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
      const { periodKey: rawPeriod, attemptLimit: rawLimit } = parsed.value;
      const periodKey = rawPeriod === undefined || rawPeriod === null || rawPeriod === '' ? null : rawPeriod;
      const attemptLimit = rawLimit === undefined ? 50 : rawLimit;
      if (
        (periodKey !== null && (typeof periodKey !== 'string' || !PERIOD_KEY_RE.test(periodKey))) ||
        !isSafeIntRange(attemptLimit, 1, 100)
      ) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const { data, error } = await supabase.rpc('course_ai_admin_get_account_usage_detail', {
        p_account_id: action.accountId,
        p_period_key: periodKey,
        p_attempt_limit: attemptLimit,
      });
      return mapRpcResponse(data, error, 200);
    }

    case 'set_account_quota': {
      if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      if (!isCanonicalUuid(action.accountId)) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const parsed = await readBoundedJsonBody(request, signal);
      if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
      const {
        periodKey,
        capMicroUsd,
        aiPaused,
        expiresAt: rawExpiresAt,
        stepUpConfirmed,
        reason,
      } = parsed.value;
      const expiresAt = rawExpiresAt === undefined || rawExpiresAt === null || rawExpiresAt === '' ? null : rawExpiresAt;
      if (
        typeof periodKey !== 'string' ||
        !PERIOD_KEY_RE.test(periodKey) ||
        !isSafeIntRange(capMicroUsd, 0, Number.MAX_SAFE_INTEGER) ||
        typeof aiPaused !== 'boolean' ||
        (expiresAt !== null && !isValidIsoTimestamptz(expiresAt)) ||
        typeof stepUpConfirmed !== 'boolean' ||
        !isTrimmedString(reason, 1, 500)
      ) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const { data, error } = await supabase.rpc('course_ai_admin_set_account_quota', {
        p_account_id: action.accountId,
        p_period_key: periodKey,
        p_cap_micro_usd: capMicroUsd,
        p_ai_paused: aiPaused,
        p_expires_at: expiresAt,
        p_step_up_confirmed: stepUpConfirmed,
        p_reason: reason,
      });
      return mapRpcResponse(data, error, 200);
    }
  }
}
