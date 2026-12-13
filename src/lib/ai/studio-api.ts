import {
  canRolePerform,
  escapeCsvCell,
  validateStudioConfig,
  type AdminPermission,
} from './studio.ts';

export interface StudioRpcClient {
  auth: {
    getUser(): Promise<{
      data: { user: { id: string; is_anonymous?: boolean } | null };
      error: { name?: string; status?: number } | null;
    }>;
  };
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
  | { readonly kind: 'set_endpoint_status'; readonly endpointId: string }
  | { readonly kind: 'set_budget_policy' }
  | { readonly kind: 'list_uncertain_attempts' }
  | { readonly kind: 'reconcile_attempt'; readonly attemptId: string }
  | { readonly kind: 'list_release_governance'; readonly revisionId: string }
  | { readonly kind: 'record_evaluation_run'; readonly revisionId: string }
  | { readonly kind: 'record_release_approval'; readonly revisionId: string }
  | { readonly kind: 'get_analytics_summary' }
  | { readonly kind: 'list_account_usage' }
  | { readonly kind: 'export_account_usage_csv' }
  | { readonly kind: 'get_account_usage_detail'; readonly accountId: string }
  | { readonly kind: 'set_account_quota'; readonly accountId: string };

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

const ALLOWED_ENVS = new Set<string>(['local', 'staging', 'production']);
const ALLOWED_CONTROLS = new Set<string>([
  'global_ai_disabled',
  'external_inference_disabled',
  'ingestion_disabled',
]);
const ALLOWED_MODALITIES = new Set<string>(['text', 'vision', 'embedding', 'rerank', 'stt']);
const ALLOWED_CAPABILITY_CLASSES = new Set<string>([
  'routine_tutor',
  'deep_tutor',
  'vision_tutor',
  'embedding',
  'rerank',
  'decision',
]);
const ALLOWED_ENDPOINT_STATUSES = new Set<string>(['draft', 'approved', 'revoked', 'quarantined']);
const ALLOWED_ENDPOINT_TRANSITIONS = new Set<string>(['approved', 'revoked', 'quarantined']);
const ALLOWED_RECONCILE_STATES = new Set<string>(['settled', 'failed_unbilled']);
const ALLOWED_APPROVAL_DECISIONS = new Set<string>(['approved', 'rejected']);
const ALLOWED_EVAL_METRICS_KEYS = new Set<string>([
  'totalCases',
  'passedCases',
  'wrongTopPages',
  'extraPages',
  'falseRefusals',
  'negativeTotal',
  'negativeRejected',
]);
const CORPUS_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SCORER_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const FORBIDDEN_MODEL_REVISION_RE =
  /^(?:openrouter\/(?:free|auto))(?::|$)|:(?:free|online|nitro|floor|exacto|extended)(?::|$)/i;
const PERIOD_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ENDPOINT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ISO_TIMESTAMPTZ_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CANONICAL_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const STRICT_POS_INT_RE = /^[1-9][0-9]*$/;
const STRICT_NON_NEG_INT_RE = /^(?:0|[1-9][0-9]*)$/;
const HOST_HEADER_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[0-9]{1,5})?$/i;
const PG_INT32_MAX = 2_147_483_647;
const MAX_JSON_BODY_BYTES = 32_768;

const NO_STORE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
};

function jsonNoStore(status: number, body: unknown): Response {
  return Response.json(body, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

function isTrimmedString(value: unknown, minLen: number, maxLen: number): value is string {
  return (
    typeof value === 'string' &&
    value.length >= minLen &&
    value.length <= maxLen &&
    value.trim() === value &&
    !value.includes('\0')
  );
}

function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_UUID_RE.test(value);
}

function isSafeIntRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function isValidIsoTimestamptz(value: unknown): value is string {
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

function parseStrictPositiveIntParam(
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

function resolveExpectedOrigin(request: Request, url: URL): string | null {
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

function isMutation(kind: AdminStudioAction['kind']): boolean {
  // audit_export and per-account usage reads append immutable audit events and are therefore state-mutating POSTs.
  return (
    kind !== 'list_revisions' &&
    kind !== 'list_uncertain_attempts' &&
    kind !== 'list_release_governance' &&
    kind !== 'get_analytics_summary'
  );
}

async function requireEmptyBody(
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

function requiredPermissionFor(action: AdminStudioAction, disabledFlag?: boolean): AdminPermission {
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
    case 'get_analytics_summary':
      return 'ai.usage.aggregate.read';
    case 'list_account_usage':
    case 'get_account_usage_detail':
      return 'ai.usage.account.read';
    case 'export_account_usage_csv':
      return 'ai.usage.export';
    case 'set_account_quota':
      return 'ai.budget.manage';
  }
}

async function readBoundedJsonBody(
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

function mapRpcResponse(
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
        return jsonNoStore(404, record);
      case 'forbidden':
      case 'step_up_required':
      case 'separation_of_duties_violation':
        return jsonNoStore(403, record);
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

export async function handleAdminStudioApi(
  request: Request,
  action: AdminStudioAction,
  getClient: (signal: AbortSignal) => Promise<StudioRpcClient>,
): Promise<Response> {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
  try {
    const supabase = await getClient(signal);
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (authError || !authData.user || authData.user.is_anonymous) {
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

    // Step 3: Action dispatch with role check, strict validation, and audited SQL RPC execution.
    switch (action.kind) {
      case 'list_revisions': {
        if (!canRolePerform(actorRole, 'ai.config.read')) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        const env = url.searchParams.get('env') ?? 'local';
        if (!ALLOWED_ENVS.has(env)) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const limit = parseStrictPositiveIntParam(url.searchParams.get('limit'), 50, 1, 100);
        if (limit === null) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_list_revisions', {
          p_environment: env,
          p_limit: limit,
        });
        return mapRpcResponse(data, error, 200);
      }

      case 'create_draft': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        const parsed = await readBoundedJsonBody(request, signal);
        if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
        const { environment, config, reason } = parsed.value;
        if (
          typeof environment !== 'string' ||
          !ALLOWED_ENVS.has(environment) ||
          !isTrimmedString(reason, 1, 500)
        ) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        let validation: { readonly valid: boolean; readonly errors: readonly string[] };
        try {
          validation = validateStudioConfig(config);
        } catch {
          return jsonNoStore(422, { error: 'validation_failed', errors: ['studio config must be a JSON object'] });
        }
        if (!validation.valid) {
          return jsonNoStore(422, { error: 'validation_failed', errors: validation.errors });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_create_draft', {
          p_environment: environment,
          p_config_json: config,
          p_reason: reason,
        });
        return mapRpcResponse(data, error, 201);
      }

      case 'update_draft': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        if (!isCanonicalUuid(action.revisionId)) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const parsed = await readBoundedJsonBody(request, signal);
        if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
        const { expectedDraftRevision, config, reason } = parsed.value;
        if (
          !isSafeIntRange(expectedDraftRevision, 1, PG_INT32_MAX) ||
          !isTrimmedString(reason, 1, 500)
        ) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        let validation: { readonly valid: boolean; readonly errors: readonly string[] };
        try {
          validation = validateStudioConfig(config);
        } catch {
          return jsonNoStore(422, { error: 'validation_failed', errors: ['studio config must be a JSON object'] });
        }
        if (!validation.valid) {
          return jsonNoStore(422, { error: 'validation_failed', errors: validation.errors });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_update_draft', {
          p_revision_id: action.revisionId,
          p_expected_draft_rev: expectedDraftRevision,
          p_config_json: config,
          p_reason: reason,
        });
        return mapRpcResponse(data, error, 200);
      }

      case 'validate_draft': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        if (!isCanonicalUuid(action.revisionId)) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const emptyCheck = await requireEmptyBody(request, signal);
        if (!emptyCheck.ok) {
          return jsonNoStore(emptyCheck.status, { error: emptyCheck.error });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_validate_draft', {
          p_revision_id: action.revisionId,
        });
        return mapRpcResponse(data, error, 200);
      }

      case 'publish_revision': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        if (!isCanonicalUuid(action.revisionId)) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const parsed = await readBoundedJsonBody(request, signal);
        if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
        const { expectedGeneration, stepUpConfirmed, reason, reviewBinding } = parsed.value;
        if (
          !isSafeIntRange(expectedGeneration, 0, Number.MAX_SAFE_INTEGER) ||
          typeof stepUpConfirmed !== 'boolean' ||
          !isTrimmedString(reason, 1, 500) ||
          typeof reviewBinding !== 'string' ||
          !SHA256_HEX_RE.test(reviewBinding)
        ) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_publish_revision', {
          p_revision_id: action.revisionId,
          p_expected_generation: expectedGeneration,
          p_step_up_confirmed: stepUpConfirmed,
          p_reason: reason,
          p_expected_binding: reviewBinding,
        });
        return mapRpcResponse(data, error, 200);
      }

      case 'rollback_config': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        const parsed = await readBoundedJsonBody(request, signal);
        if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
        const { environment, targetRevisionId, expectedGeneration, stepUpConfirmed, reason } = parsed.value;
        if (
          typeof environment !== 'string' ||
          !ALLOWED_ENVS.has(environment) ||
          !isCanonicalUuid(targetRevisionId) ||
          !isSafeIntRange(expectedGeneration, 0, Number.MAX_SAFE_INTEGER) ||
          typeof stepUpConfirmed !== 'boolean' ||
          !isTrimmedString(reason, 1, 500)
        ) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_rollback_config', {
          p_environment: environment,
          p_target_revision_id: targetRevisionId,
          p_expected_generation: expectedGeneration,
          p_step_up_confirmed: stepUpConfirmed,
          p_reason: reason,
        });
        return mapRpcResponse(data, error, 200);
      }

      case 'set_emergency_control': {
        if (
          !canRolePerform(actorRole, 'ai.emergency.disable') &&
          !canRolePerform(actorRole, 'ai.config.publish')
        ) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        const parsed = await readBoundedJsonBody(request, signal);
        if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
        const { controlKey, disabled, stepUpConfirmed, reason } = parsed.value;
        if (
          typeof controlKey !== 'string' ||
          !ALLOWED_CONTROLS.has(controlKey) ||
          typeof disabled !== 'boolean' ||
          typeof stepUpConfirmed !== 'boolean' ||
          !isTrimmedString(reason, 1, 500)
        ) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        if (!canRolePerform(actorRole, requiredPermissionFor(action, disabled))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_set_emergency_control', {
          p_control_key: controlKey,
          p_disabled: disabled,
          p_step_up_confirmed: stepUpConfirmed,
          p_reason: reason,
        });
        return mapRpcResponse(data, error, 200);
      }

      case 'audit_export': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        const emptyCheck = await requireEmptyBody(request, signal);
        if (!emptyCheck.ok) {
          return jsonNoStore(emptyCheck.status, { error: emptyCheck.error });
        }
        const limit = parseStrictPositiveIntParam(url.searchParams.get('limit'), 200, 1, 500);
        if (limit === null) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_audit_export', {
          p_limit: limit,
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
        const rows = Array.isArray(record.rows) ? (record.rows as AuditExportRow[]) : [];
        const csv = formatAuditExportCsv(rows);
        return new Response(csv, {
          status: 200,
          headers: {
            ...NO_STORE_HEADERS,
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="getstudy-ai-audit.csv"',
          },
        });
      }

      case 'upsert_endpoint': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        const parsed = await readBoundedJsonBody(request, signal);
        if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
        const {
          endpointId,
          provider,
          modelRevision,
          modality,
          capabilityClass,
          region,
          retentionPolicy,
          privateDataApproved,
          inputNanoUsdPerToken,
          outputNanoUsdPerToken,
          maxRpm,
          maxTpm,
          maxConcurrency,
          approvalStatus,
          expiresAt,
          stepUpConfirmed,
          reason,
        } = parsed.value;
        if (
          typeof endpointId !== 'string' ||
          !ENDPOINT_ID_RE.test(endpointId) ||
          !isTrimmedString(provider, 1, 128) ||
          CONTROL_CHAR_RE.test(provider) ||
          !isTrimmedString(modelRevision, 1, 160) ||
          CONTROL_CHAR_RE.test(modelRevision) ||
          typeof modality !== 'string' ||
          !ALLOWED_MODALITIES.has(modality) ||
          typeof capabilityClass !== 'string' ||
          !ALLOWED_CAPABILITY_CLASSES.has(capabilityClass) ||
          !isTrimmedString(region, 1, 64) ||
          !isTrimmedString(retentionPolicy, 1, 64) ||
          typeof privateDataApproved !== 'boolean' ||
          !isSafeIntRange(inputNanoUsdPerToken, 0, Number.MAX_SAFE_INTEGER) ||
          !isSafeIntRange(outputNanoUsdPerToken, 0, Number.MAX_SAFE_INTEGER) ||
          !isSafeIntRange(maxRpm, 1, PG_INT32_MAX) ||
          !isSafeIntRange(maxTpm, 1, PG_INT32_MAX) ||
          !isSafeIntRange(maxConcurrency, 1, PG_INT32_MAX) ||
          typeof approvalStatus !== 'string' ||
          !ALLOWED_ENDPOINT_STATUSES.has(approvalStatus) ||
          !isValidIsoTimestamptz(expiresAt) ||
          typeof stepUpConfirmed !== 'boolean' ||
          !isTrimmedString(reason, 1, 500)
        ) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        if (FORBIDDEN_MODEL_REVISION_RE.test(modelRevision)) {
          return jsonNoStore(422, {
            error: 'validation_failed',
            errors: ['forbidden_model_revision_slug'],
          });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_upsert_endpoint', {
          p_endpoint_id: endpointId,
          p_provider: provider,
          p_model_revision: modelRevision,
          p_modality: modality,
          p_capability_class: capabilityClass,
          p_region: region,
          p_retention_policy: retentionPolicy,
          p_private_data_approved: privateDataApproved,
          p_input_nano_usd_per_token: inputNanoUsdPerToken,
          p_output_nano_usd_per_token: outputNanoUsdPerToken,
          p_max_rpm: maxRpm,
          p_max_tpm: maxTpm,
          p_max_concurrency: maxConcurrency,
          p_approval_status: approvalStatus,
          p_expires_at: expiresAt,
          p_step_up_confirmed: stepUpConfirmed,
          p_reason: reason,
        });
        return mapRpcResponse(data, error, 200);
      }

      case 'set_endpoint_status': {
        if (
          !canRolePerform(actorRole, 'ai.emergency.disable') &&
          !canRolePerform(actorRole, 'ai.endpoint.approve')
        ) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        if (typeof action.endpointId !== 'string' || !ENDPOINT_ID_RE.test(action.endpointId)) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const parsed = await readBoundedJsonBody(request, signal);
        if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
        const { approvalStatus, stepUpConfirmed, reason } = parsed.value;
        if (
          typeof approvalStatus !== 'string' ||
          !ALLOWED_ENDPOINT_TRANSITIONS.has(approvalStatus) ||
          typeof stepUpConfirmed !== 'boolean' ||
          !isTrimmedString(reason, 1, 500)
        ) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const isDisable = approvalStatus !== 'approved';
        if (!canRolePerform(actorRole, requiredPermissionFor(action, isDisable))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_set_endpoint_status', {
          p_endpoint_id: action.endpointId,
          p_approval_status: approvalStatus,
          p_step_up_confirmed: stepUpConfirmed,
          p_reason: reason,
        });
        return mapRpcResponse(data, error, 200);
      }

      case 'set_budget_policy': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        const parsed = await readBoundedJsonBody(request, signal);
        if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
        const {
          periodKey,
          globalCapMicroUsd,
          studentPoolMicroUsd,
          sharedPoolMicroUsd,
          defaultAccountCapMicroUsd,
          stepUpConfirmed,
          reason,
        } = parsed.value;
        if (
          typeof periodKey !== 'string' ||
          !PERIOD_KEY_RE.test(periodKey) ||
          !isSafeIntRange(globalCapMicroUsd, 0, Number.MAX_SAFE_INTEGER) ||
          !isSafeIntRange(studentPoolMicroUsd, 0, Number.MAX_SAFE_INTEGER) ||
          !isSafeIntRange(sharedPoolMicroUsd, 0, Number.MAX_SAFE_INTEGER) ||
          !isSafeIntRange(defaultAccountCapMicroUsd, 0, Number.MAX_SAFE_INTEGER) ||
          typeof stepUpConfirmed !== 'boolean' ||
          !isTrimmedString(reason, 1, 500)
        ) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        if (
          BigInt(studentPoolMicroUsd) + BigInt(sharedPoolMicroUsd) > BigInt(globalCapMicroUsd) ||
          BigInt(defaultAccountCapMicroUsd) > BigInt(studentPoolMicroUsd)
        ) {
          return jsonNoStore(422, {
            error: 'validation_failed',
            errors: ['budget_pool_bounds_invalid'],
          });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_set_budget_policy', {
          p_period_key: periodKey,
          p_global_cap_micro_usd: globalCapMicroUsd,
          p_student_pool_micro_usd: studentPoolMicroUsd,
          p_shared_pool_micro_usd: sharedPoolMicroUsd,
          p_default_account_cap_micro_usd: defaultAccountCapMicroUsd,
          p_step_up_confirmed: stepUpConfirmed,
          p_reason: reason,
        });
        return mapRpcResponse(data, error, 200);
      }

      case 'list_uncertain_attempts': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        const limit = parseStrictPositiveIntParam(url.searchParams.get('limit'), 50, 1, 100);
        if (limit === null) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_list_uncertain_attempts', {
          p_limit: limit,
        });
        return mapRpcResponse(data, error, 200);
      }

      case 'reconcile_attempt': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        if (!isCanonicalUuid(action.attemptId)) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const parsed = await readBoundedJsonBody(request, signal);
        if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
        const { receiptId, finalState, inputTokens, outputTokens, stepUpConfirmed, reason } = parsed.value;
        if (
          !isTrimmedString(receiptId, 1, 160) ||
          CONTROL_CHAR_RE.test(receiptId) ||
          typeof finalState !== 'string' ||
          !ALLOWED_RECONCILE_STATES.has(finalState) ||
          !isSafeIntRange(inputTokens, 0, PG_INT32_MAX) ||
          !isSafeIntRange(outputTokens, 0, PG_INT32_MAX) ||
          typeof stepUpConfirmed !== 'boolean' ||
          !isTrimmedString(reason, 1, 500)
        ) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_reconcile_attempt', {
          p_attempt_id: action.attemptId,
          p_receipt_id: receiptId,
          p_final_state: finalState,
          p_input_tokens: inputTokens,
          p_output_tokens: outputTokens,
          p_step_up_confirmed: stepUpConfirmed,
          p_reason: reason,
        });
        return mapRpcResponse(data, error, 200);
      }

      case 'list_release_governance': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        if (!isCanonicalUuid(action.revisionId)) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const limit = parseStrictPositiveIntParam(url.searchParams.get('limit'), 25, 1, 100);
        if (limit === null) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_list_release_governance', {
          p_revision_id: action.revisionId,
          p_limit: limit,
        });
        return mapRpcResponse(data, error, 200);
      }

      case 'record_evaluation_run': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        if (!isCanonicalUuid(action.revisionId)) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const parsed = await readBoundedJsonBody(request, signal);
        if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
        const {
          expectedGeneration,
          expectedBinding,
          corpusId,
          corpusDigest,
          scorerVersion,
          metrics,
          reportDigest,
          passed,
          stepUpConfirmed,
          reason,
        } = parsed.value;
        if (
          !isSafeIntRange(expectedGeneration, 0, Number.MAX_SAFE_INTEGER) ||
          typeof expectedBinding !== 'string' ||
          !SHA256_HEX_RE.test(expectedBinding) ||
          typeof corpusId !== 'string' ||
          !CORPUS_ID_RE.test(corpusId) ||
          typeof corpusDigest !== 'string' ||
          !SHA256_HEX_RE.test(corpusDigest) ||
          typeof scorerVersion !== 'string' ||
          !SCORER_VERSION_RE.test(scorerVersion) ||
          !metrics ||
          typeof metrics !== 'object' ||
          Array.isArray(metrics) ||
          typeof reportDigest !== 'string' ||
          !SHA256_HEX_RE.test(reportDigest) ||
          typeof passed !== 'boolean' ||
          typeof stepUpConfirmed !== 'boolean' ||
          !isTrimmedString(reason, 1, 500)
        ) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const metricsObj = metrics as Record<string, unknown>;
        const metricErrors: string[] = [];
        for (const key of Object.keys(metricsObj)) {
          if (!ALLOWED_EVAL_METRICS_KEYS.has(key)) {
            metricErrors.push(`unsupported metrics key: ${key}`);
          }
        }
        const {
          totalCases,
          passedCases,
          wrongTopPages,
          extraPages,
          falseRefusals,
          negativeTotal,
          negativeRejected,
        } = metricsObj;
        if (!isSafeIntRange(totalCases, 1, 999_999)) metricErrors.push('totalCases must be a positive integer');
        if (!isSafeIntRange(passedCases, 0, 999_999)) metricErrors.push('passedCases must be a non-negative integer');
        else if (isSafeIntRange(totalCases, 1, 999_999) && passedCases > totalCases) {
          metricErrors.push('passedCases cannot exceed totalCases');
        }
        if (!isSafeIntRange(wrongTopPages, 0, 999_999)) metricErrors.push('wrongTopPages must be a non-negative integer');
        if (!isSafeIntRange(extraPages, 0, 999_999)) metricErrors.push('extraPages must be a non-negative integer');
        if (!isSafeIntRange(falseRefusals, 0, 999_999)) metricErrors.push('falseRefusals must be a non-negative integer');
        if ((negativeTotal === undefined) !== (negativeRejected === undefined)) {
          metricErrors.push('negativeTotal_and_negativeRejected_must_be_paired');
        }
        if (negativeTotal !== undefined && !isSafeIntRange(negativeTotal, 0, 999_999)) {
          metricErrors.push('negativeTotal must be a non-negative integer');
        }
        if (negativeRejected !== undefined) {
          if (!isSafeIntRange(negativeRejected, 0, 999_999)) {
            metricErrors.push('negativeRejected must be a non-negative integer');
          } else if (isSafeIntRange(negativeTotal, 0, 999_999) && negativeRejected > negativeTotal) {
            metricErrors.push('negativeRejected cannot exceed negativeTotal');
          }
        }
        if (passed && metricErrors.length === 0) {
          if (passedCases !== totalCases || wrongTopPages !== 0 || extraPages !== 0 || falseRefusals !== 0) {
            metricErrors.push('metrics_do_not_satisfy_pass_gate');
          }
          if (
            negativeTotal !== undefined &&
            negativeRejected !== undefined &&
            negativeRejected !== negativeTotal
          ) {
            metricErrors.push('negative_slice_not_fully_rejected');
          }
        }
        if (metricErrors.length > 0) {
          return jsonNoStore(422, { error: 'validation_failed', errors: metricErrors });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_record_evaluation_run', {
          p_revision_id: action.revisionId,
          p_expected_generation: expectedGeneration,
          p_expected_binding: expectedBinding,
          p_corpus_id: corpusId,
          p_corpus_digest: corpusDigest,
          p_scorer_version: scorerVersion,
          p_metrics_json: metricsObj,
          p_report_digest: reportDigest,
          p_passed: passed,
          p_step_up_confirmed: stepUpConfirmed,
          p_reason: reason,
        });
        return mapRpcResponse(data, error, 201);
      }

      case 'record_release_approval': {
        if (!canRolePerform(actorRole, requiredPermissionFor(action))) {
          return jsonNoStore(403, { error: 'forbidden' });
        }
        if (!isCanonicalUuid(action.revisionId)) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const parsed = await readBoundedJsonBody(request, signal);
        if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
        const {
          expectedGeneration,
          expectedBinding,
          evaluationRunId,
          decision,
          stepUpConfirmed,
          rationale,
        } = parsed.value;
        const normalizedEvalId = evaluationRunId === undefined ? null : evaluationRunId;
        if (
          !isSafeIntRange(expectedGeneration, 0, Number.MAX_SAFE_INTEGER) ||
          typeof expectedBinding !== 'string' ||
          !SHA256_HEX_RE.test(expectedBinding) ||
          (normalizedEvalId !== null && !isCanonicalUuid(normalizedEvalId)) ||
          typeof decision !== 'string' ||
          !ALLOWED_APPROVAL_DECISIONS.has(decision) ||
          (decision === 'approved' && normalizedEvalId === null) ||
          typeof stepUpConfirmed !== 'boolean' ||
          !isTrimmedString(rationale, 1, 500)
        ) {
          return jsonNoStore(400, { error: 'invalid_request' });
        }
        const { data, error } = await supabase.rpc('course_ai_admin_record_release_approval', {
          p_revision_id: action.revisionId,
          p_expected_generation: expectedGeneration,
          p_expected_binding: expectedBinding,
          p_evaluation_run_id: normalizedEvalId,
          p_decision: decision,
          p_step_up_confirmed: stepUpConfirmed,
          p_rationale: rationale,
        });
        return mapRpcResponse(data, error, 201);
      }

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
  } catch {
    return jsonNoStore(404, { error: 'not_found' });
  }
}
