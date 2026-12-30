import { escapeCsvCell, type AdminPermission } from '../studio.ts';
import type { SessionAssuranceAuthClient } from '../../auth/session-assurance.ts';

export interface StudioRpcClient extends SessionAssuranceAuthClient {
  rpc(
    fn: string,
    args?: Record<string, unknown>,
  ): Promise<{ data: unknown; error: { message?: string } | null }>;
}

export type AdminStudioAction =
  | { readonly kind: 'list_revisions' }
  | { readonly kind: 'create_draft' }
  | { readonly kind: 'update_draft'; readonly revisionId: string }
  | { readonly kind: 'validate_draft'; readonly revisionId: string }
  | { readonly kind: 'publish_revision'; readonly revisionId: string }
  | { readonly kind: 'rollback_config' }
  | { readonly kind: 'set_emergency_control' }
  | { readonly kind: 'audit_export' }
  | { readonly kind: 'upsert_endpoint' }
  | { readonly kind: 'qualify_endpoint' }
  | { readonly kind: 'set_endpoint_status'; readonly endpointId: string }
  | { readonly kind: 'set_budget_policy' }
  | { readonly kind: 'list_uncertain_attempts' }
  | { readonly kind: 'reconcile_attempt'; readonly attemptId: string }
  | { readonly kind: 'list_release_governance'; readonly revisionId: string }
  | { readonly kind: 'record_evaluation_run'; readonly revisionId: string }
  | { readonly kind: 'record_release_approval'; readonly revisionId: string }
  | { readonly kind: 'set_release_posture' }
  | { readonly kind: 'set_canary_account' }
  | { readonly kind: 'get_analytics_summary' }
  | { readonly kind: 'get_stage_metrics_summary' }
  | { readonly kind: 'list_canary_traces' }
  | { readonly kind: 'clear_canary_traces' }
  | { readonly kind: 'list_account_usage' }
  | { readonly kind: 'export_account_usage_csv' }
  | { readonly kind: 'get_account_usage_detail'; readonly accountId: string }
  | { readonly kind: 'set_account_quota'; readonly accountId: string };

export interface StudioHandlerContext {
  readonly request: Request;
  readonly url: URL;
  readonly signal: AbortSignal;
  readonly supabase: StudioRpcClient;
  readonly actorRole: string;
}

export interface AccountUsageExportItem {
  readonly accountId: string;
  readonly aiPaused: boolean;
  readonly hasOverride: boolean;
  readonly effectiveCapMicroUsd: number | null;
  readonly overrideCapMicroUsd: number | null;
  readonly overrideExpiresAt: string | null;
  readonly spentMicroUsd: number;
  readonly reservedMicroUsd: number;
  readonly uncertainMicroUsd: number;
  readonly committedExposureMicroUsd: number;
  readonly attemptCount: number;
  readonly runCount: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface AuditExportRow {
  readonly eventId: string;
  readonly createdAt: string;
  readonly actorRole: string;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly environment: string;
  readonly reason: string;
}

export const ALLOWED_ENVS = new Set<string>(['local', 'staging', 'production']);
export const ALLOWED_CONTROLS = new Set<string>([
  'global_ai_disabled',
  'external_inference_disabled',
  'ingestion_disabled',
]);
export const ALLOWED_MODALITIES = new Set<string>(['text', 'vision', 'embedding', 'rerank', 'stt']);
export const ALLOWED_CAPABILITY_CLASSES = new Set<string>([
  'routine_tutor',
  'deep_tutor',
  'vision_tutor',
  'embedding',
  'rerank',
  'decision',
]);
export const ALLOWED_ENDPOINT_STATUSES = new Set<string>(['draft', 'approved', 'revoked', 'quarantined']);
export const ALLOWED_ENDPOINT_TRANSITIONS = new Set<string>(['approved', 'revoked', 'quarantined']);
export const ALLOWED_RECONCILE_STATES = new Set<string>(['settled', 'failed_unbilled']);
export const ALLOWED_APPROVAL_DECISIONS = new Set<string>(['approved', 'rejected']);
export const ALLOWED_RELEASE_POSTURES = new Set<string>(['NO_GO', 'CANARY', 'GO']);
export const ALLOWED_EVAL_METRICS_KEYS = new Set<string>([
  'totalCases',
  'passedCases',
  'wrongTopPages',
  'extraPages',
  'falseRefusals',
  'negativeTotal',
  'negativeRejected',
]);
export const CORPUS_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const SCORER_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const FORBIDDEN_MODEL_REVISION_RE =
  /\s|^(?:openrouter\/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended|batch|tee)(?::|$)/i;
export const PERIOD_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const ENDPOINT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ISO_TIMESTAMPTZ_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CANONICAL_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const STRICT_POS_INT_RE = /^[1-9][0-9]*$/;
const STRICT_NON_NEG_INT_RE = /^(?:0|[1-9][0-9]*)$/;
const HOST_HEADER_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[0-9]{1,5})?$/i;
export const PG_INT32_MAX = 2_147_483_647;
export const MAX_JSON_BODY_BYTES = 65_536;

export const NO_STORE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

export function jsonNoStore(status: number, body: unknown): Response {
  return Response.json(body, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

export function isTrimmedString(value: unknown, minLen: number, maxLen: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= minLen &&
    value.length <= maxLen &&
    value.trim() === value &&
    !CONTROL_CHAR_RE.test(value)
  );
}

export function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_UUID_RE.test(value);
}

export function isSafeIntRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function isValidIsoTimestamptz(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = ISO_TIMESTAMPTZ_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  if (m[8] !== undefined && (Number(m[8]) > 14 || Number(m[9]) > 59)) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

export function parseStrictPositiveIntParam(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === null) return fallback;
  if (!STRICT_POS_INT_RE.test(raw)) return null;
  const parsed = Number(raw);
  return isSafeIntRange(parsed, min, max) ? parsed : null;
}

export function resolveExpectedOrigin(request: Request, url: URL): string | null {
  const isVercel = process.env.VERCEL === '1';
  const rawHost =
    (isVercel ? request.headers.get('x-forwarded-host') : null) ?? request.headers.get('host');
  if (rawHost === null) {
    return url.origin;
  }
  const host = rawHost.trim();
  if (!HOST_HEADER_RE.test(host)) {
    return null;
  }
  const rawProto = isVercel ? request.headers.get('x-forwarded-proto')?.trim().toLowerCase() : null;
  const protocol =
    rawProto === 'https'
      ? 'https:'
      : rawProto === 'http'
        ? 'http:'
        : isVercel
          ? 'https:'
          : url.protocol;
  try {
    return new URL(`${protocol}//${host}`).origin;
  } catch {
    return null;
  }
}

export function isMutation(kind: AdminStudioAction['kind']): boolean {
  // audit_export and per-account usage reads append immutable audit events and are therefore state-mutating POSTs.
  return (
    kind !== 'list_revisions' &&
    kind !== 'list_uncertain_attempts' &&
    kind !== 'list_release_governance' &&
    kind !== 'get_analytics_summary' &&
    kind !== 'get_stage_metrics_summary' &&
    kind !== 'list_canary_traces'
  );
}

export async function requireEmptyBody(
  request: Request,
  signal: AbortSignal,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly status: number; readonly error: string }> {
  const declaredLen = request.headers.get('content-length');
  if (declaredLen !== null) {
    const trimmed = declaredLen.trim();
    if (!STRICT_NON_NEG_INT_RE.test(trimmed)) {
      return { ok: false, status: 400, error: 'invalid_request' };
    }
    if (trimmed !== '0') {
      return { ok: false, status: 413, error: 'body_too_large' };
    }
  }
  if (!request.body) {
    return { ok: true };
  }
  const reader = request.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413, error: 'body_too_large' };
      }
    }
  } catch {
    return { ok: false, status: 400, error: 'invalid_request' };
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  return { ok: true };
}

export function requiredPermissionFor(action: AdminStudioAction, disabledFlag?: boolean): AdminPermission {
  switch (action.kind) {
    case 'list_revisions':
      return 'ai.config.read';
    case 'create_draft':
    case 'update_draft':
    case 'validate_draft':
      return 'ai.config.edit';
    case 'publish_revision':
    case 'rollback_config':
      return 'ai.config.publish';
    case 'set_emergency_control':
      return disabledFlag === true ? 'ai.emergency.disable' : 'ai.config.publish';
    case 'audit_export':
      return 'ai.usage.export';
    case 'upsert_endpoint':
    case 'qualify_endpoint':
      return 'ai.endpoint.approve';
    case 'set_endpoint_status':
      return disabledFlag === true ? 'ai.emergency.disable' : 'ai.endpoint.approve';
    case 'set_budget_policy':
      return 'ai.budget.manage';
    case 'list_uncertain_attempts':
    case 'reconcile_attempt':
      return 'ai.reconcile';
    case 'list_release_governance':
      return 'ai.config.read';
    case 'record_evaluation_run':
      return 'ai.eval.record';
    case 'record_release_approval':
      return 'ai.release.approve';
    case 'set_release_posture':
    case 'set_canary_account':
      return disabledFlag === true ? 'ai.emergency.disable' : 'ai.config.publish';
    case 'get_analytics_summary':
    case 'get_stage_metrics_summary':
      return 'ai.usage.aggregate.read';
    case 'list_account_usage':
    case 'get_account_usage_detail':
    case 'list_canary_traces':
      return 'ai.usage.account.read';
    case 'clear_canary_traces':
      return 'ai.config.publish';
    case 'export_account_usage_csv':
      return 'ai.usage.export';
    case 'set_account_quota':
      return 'ai.budget.manage';
  }
}

export async function readBoundedJsonBody(
  request: Request,
  signal: AbortSignal,
): Promise<{ readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly status: number; readonly error: string }> {
  const ct = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (ct !== 'application/json') {
    return { ok: false, status: 415, error: 'unsupported_media_type' };
  }
  const declaredLen = request.headers.get('content-length');
  if (declaredLen !== null) {
    const parsedLen = Number(declaredLen);
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > MAX_JSON_BODY_BYTES) {
      return { ok: false, status: 413, error: 'body_too_large' };
    }
  }
  if (!request.body) {
    return { ok: false, status: 400, error: 'invalid_request' };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_JSON_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413, error: 'body_too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: 'invalid_request' };
  } finally {
    signal.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let parsed: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(merged);
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: 'invalid_request' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: 'invalid_request' };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

export function mapRpcResponse(
  data: unknown,
  error: { message?: string } | null,
  successStatus = 200,
): Response {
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
    switch (record.error) {
      case 'not_found':
      case 'attempt_not_found':
      case 'evaluation_not_found':
      case 'qualification_run_not_found':
        return jsonNoStore(404, record);
      case 'forbidden':
      case 'step_up_required':
      case 'separation_of_duties_violation':
        return jsonNoStore(403, record);
      case 'probe_rate_limited':
        return jsonNoStore(429, record);
      case 'conflict':
      case 'immutable_revision':
      case 'reconciliation_conflict':
      case 'receipt_conflict':
      case 'attempt_not_uncertain':
      case 'binding_mismatch':
        return jsonNoStore(409, record);
      case 'invalid_request':
        return jsonNoStore(400, record);
      case 'validation_failed':
      case 'validation_required':
      case 'review_required':
      case 'passing_evaluation_required':
      case 'invalid_rollback_target':
      case 'rollback_ineligible_under_current_policy':
      case 'probe_cost_cap_exceeded':
      case 'daily_probe_budget_exhausted':
      case 'pool_budget_exhausted':
      case 'global_budget_exhausted':
      case 'global_uncertain_budget_exceeded':
      case 'endpoint_not_probeable':
      case 'inference_disabled':
      case 'qualification_run_expired':
      case 'incomplete_probe_matrix':
      case 'go_gate_failed':
      case 'go_gate_v2_required':
        return jsonNoStore(422, record);
      default:
        return jsonNoStore(400, { error: 'invalid_request' });
    }
  }
  return jsonNoStore(successStatus, record);
}

const AUDIT_CSV_HEADERS = [
  'eventId',
  'createdAt',
  'actorRole',
  'action',
  'targetType',
  'targetId',
  'environment',
  'reason',
] as const;

export function formatAuditExportCsv(rows: readonly AuditExportRow[]): string {
  const headerLine = AUDIT_CSV_HEADERS.map(h => escapeCsvCell(h)).join(',');
  const dataLines = rows.map(row =>
    [
      row.eventId,
      row.createdAt,
      row.actorRole,
      row.action,
      row.targetType,
      row.targetId,
      row.environment,
      row.reason,
    ]
      .map(cell => escapeCsvCell(cell))
      .join(','),
  );
  return [headerLine, ...dataLines].join('\r\n');
}

const ACCOUNT_USAGE_CSV_HEADERS = [
  'periodKey',
  'timeBasis',
  'asOf',
  'accountId',
  'aiPaused',
  'hasOverride',
  'effectiveCapMicroUsd',
  'overrideCapMicroUsd',
  'overrideExpiresAt',
  'spentMicroUsd',
  'reservedMicroUsd',
  'uncertainMicroUsd',
  'committedExposureMicroUsd',
  'attemptCount',
  'runCount',
  'inputTokens',
  'outputTokens',
] as const;

export function formatAccountUsageExportCsv(
  periodKey: string,
  asOf: string,
  items: readonly AccountUsageExportItem[],
): string {
  const headerLine = ACCOUNT_USAGE_CSV_HEADERS.map(h => escapeCsvCell(h)).join(',');
  const dataLines = items.map(item =>
    [
      periodKey,
      'UTC',
      asOf,
      item.accountId,
      String(Boolean(item.aiPaused)),
      String(Boolean(item.hasOverride)),
      item.effectiveCapMicroUsd === null || item.effectiveCapMicroUsd === undefined
        ? ''
        : String(item.effectiveCapMicroUsd),
      item.overrideCapMicroUsd === null || item.overrideCapMicroUsd === undefined
        ? ''
        : String(item.overrideCapMicroUsd),
      item.overrideExpiresAt ?? '',
      String(item.spentMicroUsd ?? 0),
      String(item.reservedMicroUsd ?? 0),
      String(item.uncertainMicroUsd ?? 0),
      String(item.committedExposureMicroUsd ?? 0),
      String(item.attemptCount ?? 0),
      String(item.runCount ?? 0),
      String(item.inputTokens ?? 0),
      String(item.outputTokens ?? 0),
    ]
      .map(cell => escapeCsvCell(cell))
      .join(','),
  );
  return [headerLine, ...dataLines].join('\r\n');
}
