import { createHash, randomUUID } from 'node:crypto';
import { getServiceRoleSupabase } from '../../supabase/service.ts';
import {
  buildCapabilityProfileFromProbes,
  evaluateBackupResilience,
  isValidExactEndpointSlug,
  parseOpenRouterZdrCatalog,
  QUALIFICATION_PROBES,
  type OpenRouterZdrCatalogEndpoint,
  type QualificationProbeKey,
  type QualificationProbeOutcome,
  type VerifiedZdrStatus,
} from '../endpoint-capabilities.ts';
import { readBoundedResponseText, validateOpenRouterOrigin } from '../gateway/protocol.ts';
import {
  TUTOR_ANSWER_STRICT_JSON_SCHEMA,
  adaptStrictProviderTutorDraft,
} from '../gateway/structured-schema.ts';
import {
  TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA,
  type TutorSchemaVersion,
} from '../gateway/structured-schema-v2.ts';
import { parseStrictSingleJsonEnvelope } from '../gateway/local-json-repair.ts';
import { buildMicroSpanIndex } from '../micro-spans.ts';
import { normalizeAndValidateV2Draft } from '../semantic-normalizer.ts';
import { verifyAcademicAnswer } from '../academic-verifier.ts';
import { stripMarkdownJsonFence } from '../gateway/transport.ts';
import { UNBILLED_HTTP_STATUSES, isValidPgNonNegativeInt } from '../gateway/types.ts';
import { canRolePerform } from '../studio.ts';
import { validateTutorDraft } from '../tutor-output.ts';
import {
  CONTROL_CHAR_RE,
  ENDPOINT_ID_RE,
  FORBIDDEN_MODEL_REVISION_RE,
  isSafeIntRange,
  isTrimmedString,
  jsonNoStore,
  mapRpcResponse,
  readBoundedJsonBody,
  requiredPermissionFor,
  type StudioHandlerContext,
} from './shared.ts';

const ZDR_CATALOG_MAX_BYTES = 2 * 1024 * 1024;
const PROBE_RESPONSE_MAX_BYTES = 512 * 1024;
const PROBE_FETCH_TIMEOUT_MS = 16_000;
const INSPECT_FETCH_TIMEOUT_MS = 12_000;
const PROBE_KEYS: readonly QualificationProbeKey[] = ['probe_1', 'probe_2', 'probe_3'];
const ALLOWED_ZDR_STATUSES = new Set<string>(['standard_zdr', 'verified_zdr', 'unknown']);
const ALLOWED_BYOK_POLICIES = new Set<string>(['none', 'byok_disallowed', 'private_only']);
const STRICT_SCHEMA_FINGERPRINT_SHA256 = createHash('sha256')
  .update(JSON.stringify(TUTOR_ANSWER_STRICT_JSON_SCHEMA), 'utf8')
  .digest('hex');
const STRICT_SCHEMA_V2_FINGERPRINT_SHA256 = createHash('sha256')
  .update(JSON.stringify(TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA), 'utf8')
  .digest('hex');
export const PROMPT_CONTRACT_VERSION_V1 = 'prompt-v1';
export const PROMPT_CONTRACT_VERSION_V2 = 'prompt-v5.1-v2';
const PROBE1_CANONICAL_QUOTE =
  "Chapitre 5 — Les pointeurs. Une variable normale contient une valeur (ex: int x = 8 à l'adresse 1008). Un pointeur int *p = &x stocke l'adresse mémoire 1008 de x. L'opérateur & récupère l'adresse, et *p accède à la valeur pointée (8).";

export interface QualifyServiceRpcClient {
  rpc(
    fn: string,
    args?: Record<string, unknown>,
  ): Promise<{ readonly data: unknown; readonly error: { readonly message?: string } | null }>;
}

export interface QualifyEndpointDeps {
  readonly fetchImpl?: typeof fetch;
  readonly openRouterOrigin?: string;
  readonly openRouterApiKey?: string | null;
  readonly allowLoopbackMock?: boolean;
  readonly getServiceRpcClient?: () => QualifyServiceRpcClient | null;
  readonly now?: () => Date;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function currentUtcPeriodKey(now: Date): string {
  return `${String(now.getUTCFullYear()).padStart(4, '0')}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function parseMicroUsd(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    const val = Math.round(raw * 1_000_000);
    return Number.isSafeInteger(val) && val >= 0 ? val : null;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const n = Number(raw.trim());
    if (Number.isFinite(n) && n >= 0) {
      const val = Math.round(n * 1_000_000);
      return Number.isSafeInteger(val) && val >= 0 ? val : null;
    }
  }
  return null;
}

function createDefaultServiceRpcClient(): QualifyServiceRpcClient | null {
  const admin = getServiceRoleSupabase();
  if (!admin) return null;
  return {
    async rpc(fn: string, args?: Record<string, unknown>) {
      const res = await admin.rpc(fn as never, (args ?? {}) as never);
      return {
        data: res.data,
        error: res.error ? { message: res.error.message } : null,
      };
    },
  };
}

function extractRetryAfterSeconds(res: Response): number | null {
  const raw = res.headers.get('retry-after');
  if (!raw) return null;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) && n > 0 && n <= 3600 ? n : null;
}

function resolveProbePrompts(
  probeKey: QualificationProbeKey,
  schemaVersion: TutorSchemaVersion,
): { readonly systemPrompt: string; readonly userPrompt: string } {
  const def = QUALIFICATION_PROBES[probeKey];
  if (schemaVersion !== 'v2') {
    return { systemPrompt: def.systemPrompt, userPrompt: def.userPrompt };
  }
  const systemPrompt =
    probeKey === 'probe_1'
      ? 'Return ONLY JSON {"status":"answer","reason":null,"sections":[{"kind":"course"|"general"|"practice"|"callout","body":"markdown","cites":["S1"]}]}. Cite ONLY provided S-ids (S1) for kind:"course"; use cites:[] for kind:"general"/"practice".'
      : 'Return ONLY JSON {"status":"answer","reason":null,"sections":[{"kind":"general"|"practice"|"callout","body":"markdown","cites":[]}]}. Answer clearly in the student language with exact formulas.';
  const userPrompt =
    probeKey === 'probe_1'
      ? `EVIDENCE:\n[S1 | p.1] ${PROBE1_CANONICAL_QUOTE}\n\nQUESTION: Explique simplement ce que contient un pointeur et ce que fait *p.`
      : def.userPrompt;
  return { systemPrompt, userPrompt };
}

function buildProbeChatBody(input: {
  readonly probeKey: QualificationProbeKey;
  readonly modelRevision: string;
  readonly exactEndpointSlug: string;
  readonly supportsTemperature: boolean;
  readonly supportsReasoningEffort: boolean;
  readonly useStrictSchema: boolean;
  readonly schemaVersion: TutorSchemaVersion;
}): Record<string, unknown> {
  const def = QUALIFICATION_PROBES[input.probeKey];
  const useV2 = input.schemaVersion === 'v2';
  const { systemPrompt, userPrompt } = resolveProbePrompts(input.probeKey, input.schemaVersion);
  const body: Record<string, unknown> = {
    model: input.modelRevision,
    max_tokens: def.maxOutputTokens,
    stream: false,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    response_format: input.useStrictSchema
      ? useV2
        ? {
            type: 'json_schema',
            json_schema: {
              name: 'getstudy_tutor_answer_v2',
              strict: true,
              schema: TUTOR_ANSWER_V2_STRICT_JSON_SCHEMA,
            },
          }
        : {
            type: 'json_schema',
            json_schema: {
              name: 'getstudy_tutor_answer_v1',
              strict: true,
              schema: TUTOR_ANSWER_STRICT_JSON_SCHEMA,
            },
          }
      : { type: 'json_object' },
    provider: {
      order: [input.exactEndpointSlug],
      only: [input.exactEndpointSlug],
      allow_fallbacks: false,
      data_collection: 'deny',
      zdr: true,
      require_parameters: true,
    },
  };
  if (input.supportsTemperature) {
    body.temperature = 0.1;
  }
  if (input.supportsReasoningEffort) {
    // Never send reasoning.max_tokens to endpoints advertising effort-only reasoning (PR 3 §3.2).
    body.reasoning = { effort: 'low' };
  }
  return body;
}

function validateProbeOutput(
  probeKey: QualificationProbeKey,
  rawContent: string,
  usedStrictSchema: boolean,
  schemaVersion: TutorSchemaVersion,
): { readonly ok: true } | { readonly ok: false; readonly failureCode: string } {
  const spans =
    probeKey === 'probe_1'
      ? [
          {
            id: 'qual-p1',
            documentId: '00000000-0000-4000-8000-000000000001',
            sourceVersion: 'qual-v1',
            sourceSha256: 'a'.repeat(64),
            parser: 'pdfium',
            page: 1,
            start: 0,
            end: [...PROBE1_CANONICAL_QUOTE].length,
            quote: PROBE1_CANONICAL_QUOTE,
            quoteSha256: sha256Hex(PROBE1_CANONICAL_QUOTE),
          },
        ]
      : [];

  if (schemaVersion === 'v2') {
    const parsedEnv = parseStrictSingleJsonEnvelope(rawContent);
    if (!parsedEnv.ok) {
      return { ok: false, failureCode: parsedEnv.reason };
    }
    const groundingMode = probeKey === 'probe_1' ? 'course_grounded' : 'general_no_evidence';
    const microSpanIndex = groundingMode === 'course_grounded' ? buildMicroSpanIndex(spans) : null;
    const projection = normalizeAndValidateV2Draft(parsedEnv.value, {
      groundingMode,
      microSpanIndex,
    });
    if (projection.status === 'validation_failed') {
      return { ok: false, failureCode: projection.reason ?? 'draft_validation_failed' };
    }
    if (projection.blocks.length === 0) {
      return { ok: false, failureCode: 'all_blocks_rejected' };
    }
    const { userPrompt: sentUserPrompt } = resolveProbePrompts(probeKey, 'v2');
    const verified = verifyAcademicAnswer(projection, spans, {
      groundingMode,
      courseFirst: probeKey === 'probe_1',
      question: sentUserPrompt,
    });
    if (
      !verified.passed ||
      verified.verifiedBlocks.length === 0 ||
      verified.rejectedBlockCount > 0 ||
      (probeKey === 'probe_1' && verified.groundedBlockCount === 0)
    ) {
      return {
        ok: false,
        failureCode:
          verified.failureCode ??
          (verified.rejectedBlockCount > 0
            ? 'partial_block_rejection'
            : probeKey === 'probe_1' && verified.groundedBlockCount === 0
              ? 'course_first_ungrounded'
              : 'verification_rejected'),
      };
    }
    return { ok: true };
  }

  const trimmed = stripMarkdownJsonFence(rawContent);
  if (!trimmed) return { ok: false, failureCode: 'empty_model_content' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, failureCode: 'invalid_model_json' };
  }
  const normalized = usedStrictSchema ? adaptStrictProviderTutorDraft(parsed) : parsed;
  const projection = validateTutorDraft(normalized, {
    canonicalSpans: spans,
    groundingMode: probeKey === 'probe_1' ? 'course_grounded' : 'general_no_evidence',
  });
  if (projection.status === 'validation_failed') {
    return { ok: false, failureCode: projection.reason ?? 'draft_validation_failed' };
  }
  if (projection.blocks.length === 0) {
    return { ok: false, failureCode: 'all_blocks_rejected' };
  }
  return { ok: true };
}

async function fetchZdrCatalogForModel(input: {
  readonly fetchImpl: typeof fetch;
  readonly validatedOrigin: string;
  readonly modelRevision: string;
  readonly signal: AbortSignal;
}): Promise<
  | { readonly ok: true; readonly endpoints: readonly OpenRouterZdrCatalogEndpoint[] }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly httpStatus?: number }
> {
  const inspectSignal = AbortSignal.any([input.signal, AbortSignal.timeout(INSPECT_FETCH_TIMEOUT_MS)]);
  let res: Response;
  try {
    res = await input.fetchImpl(`${input.validatedOrigin}/api/v1/endpoints/zdr`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: inspectSignal,
    });
  } catch {
    return { ok: false, status: 502, error: 'zdr_catalog_unavailable' };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, status: 502, error: 'zdr_catalog_unavailable', httpStatus: res.status };
  }
  let rawText: string;
  try {
    rawText = await readBoundedResponseText(res, ZDR_CATALOG_MAX_BYTES);
  } catch {
    return { ok: false, status: 502, error: 'zdr_catalog_oversized' };
  }
  let catalogJson: unknown;
  try {
    catalogJson = JSON.parse(rawText);
  } catch {
    return { ok: false, status: 502, error: 'zdr_catalog_invalid' };
  }
  return {
    ok: true,
    endpoints: parseOpenRouterZdrCatalog(catalogJson, input.modelRevision),
  };
}

async function settleProbeSafely(
  serviceRpc: QualifyServiceRpcClient,
  args: Record<string, unknown>,
): Promise<{ readonly ok: boolean; readonly data: Record<string, unknown> | null }> {
  try {
    const res = await serviceRpc.rpc('course_ai_service_settle_admin_probe', args);
    if (
      res.error ||
      !res.data ||
      typeof res.data !== 'object' ||
      Array.isArray(res.data) ||
      'error' in (res.data as Record<string, unknown>)
    ) {
      return { ok: false, data: null };
    }
    return { ok: true, data: res.data as Record<string, unknown> };
  } catch {
    return { ok: false, data: null };
  }
}

/**
 * Admin Endpoint ZDR Inspector & 3-Probe High-Signal Qualifier (PR 2B — F01 / F04 / F09 / F11 / F15 / A02 / A08 / A14).
 *
 * Security & Financial Invariants:
 * - Authoritative `provider` and `modelRevision` are ALWAYS loaded from `course_ai.endpoint_approvals`
 *   (via `course_ai_admin_overview`); client-supplied `provider`/`modelRevision` are never trusted.
 * - Live OpenRouter `/api/v1/endpoints/zdr` catalog is cross-checked server-side inside `run_matrix`
 *   to derive `safetyRetention`, `contextLength`, `supportsTemperature`, `supportsReasoningEffort`, and
 *   `supportedParameters` directly from OpenRouter (zero client-trusted capability inputs).
 * - Every probe is atomically reserved & settled via `service_role` (`<= $0.03` + daily probe cap),
 *   settlement failures halt qualification fail-closed, and ambiguous non-200 HTTP responses (`500`, `504`,
 *   `408`, `520-524`, non-200 `2xx`) are quarantined as `'uncertain'` matching `UNBILLED_HTTP_STATUSES`.
 */
export async function handleQualifyEndpointAction(
  ctx: StudioHandlerContext,
  deps: QualifyEndpointDeps = {},
): Promise<Response> {
  const { request, signal, supabase, actorRole } = ctx;
  if (!canRolePerform(actorRole, requiredPermissionFor({ kind: 'qualify_endpoint' }))) {
    return jsonNoStore(403, { error: 'forbidden' });
  }

  const parsed = await readBoundedJsonBody(request, signal);
  if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });

  const mode = parsed.value.mode;
  if (mode !== 'inspect' && mode !== 'run_matrix') {
    return jsonNoStore(400, { error: 'invalid_request' });
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const rawOrigin = deps.openRouterOrigin ?? 'https://openrouter.ai';
  let validatedOrigin: string;
  try {
    validatedOrigin = validateOpenRouterOrigin(rawOrigin, {
      allowLoopbackMock: deps.allowLoopbackMock === true,
    });
  } catch {
    return jsonNoStore(503, { error: 'temporarily_unavailable' });
  }

  if (mode === 'inspect') {
    const { modelRevision, backupExactSlug } = parsed.value;
    if (
      !isTrimmedString(modelRevision, 1, 160) ||
      CONTROL_CHAR_RE.test(modelRevision) ||
      /\s/.test(modelRevision)
    ) {
      return jsonNoStore(400, { error: 'invalid_request' });
    }
    if (FORBIDDEN_MODEL_REVISION_RE.test(modelRevision)) {
      return jsonNoStore(422, {
        error: 'validation_failed',
        errors: ['forbidden_model_revision_slug'],
      });
    }
    if (
      backupExactSlug !== undefined &&
      backupExactSlug !== null &&
      !isValidExactEndpointSlug(backupExactSlug)
    ) {
      return jsonNoStore(400, { error: 'invalid_request' });
    }

    const catalog = await fetchZdrCatalogForModel({
      fetchImpl,
      validatedOrigin,
      modelRevision,
      signal,
    });
    if (!catalog.ok) {
      return jsonNoStore(catalog.status, {
        error: catalog.error,
        ...(catalog.httpStatus !== undefined ? { httpStatus: catalog.httpStatus } : {}),
      });
    }

    const backupResilience = evaluateBackupResilience(
      catalog.endpoints[0]?.exactEndpointSlug ?? null,
      typeof backupExactSlug === 'string' ? backupExactSlug : null,
    );
    return jsonNoStore(200, {
      mode: 'inspect',
      modelRevision,
      endpoints: catalog.endpoints,
      backupResilience,
      schemaFingerprintSha256: STRICT_SCHEMA_FINGERPRINT_SHA256,
      schemaV2FingerprintSha256: STRICT_SCHEMA_V2_FINGERPRINT_SHA256,
    });
  }

  // mode === 'run_matrix'
  const {
    endpointId,
    provider: clientProvider,
    modelRevision: clientModelRevision,
    exactEndpointSlug,
    regionOrTier,
    verifiedZdrStatus,
    accountGuardrailId,
    byokPrivatePolicy,
    backupExactSlug,
    ttlDays,
    schemaVersion: rawSchemaVersion,
    stepUpConfirmed,
    reason,
  } = parsed.value;

  if (
    typeof endpointId !== 'string' ||
    !ENDPOINT_ID_RE.test(endpointId) ||
    (clientProvider !== undefined && !isTrimmedString(clientProvider, 1, 128)) ||
    (clientModelRevision !== undefined &&
      (!isTrimmedString(clientModelRevision, 1, 160) || /\s/.test(clientModelRevision))) ||
    !isValidExactEndpointSlug(exactEndpointSlug) ||
    (regionOrTier !== undefined && regionOrTier !== null && !isTrimmedString(regionOrTier, 1, 64)) ||
    (verifiedZdrStatus !== undefined &&
      (typeof verifiedZdrStatus !== 'string' || !ALLOWED_ZDR_STATUSES.has(verifiedZdrStatus))) ||
    (accountGuardrailId !== undefined &&
      accountGuardrailId !== null &&
      !isTrimmedString(accountGuardrailId, 1, 128)) ||
    (byokPrivatePolicy !== undefined &&
      (typeof byokPrivatePolicy !== 'string' || !ALLOWED_BYOK_POLICIES.has(byokPrivatePolicy))) ||
    (backupExactSlug !== undefined &&
      backupExactSlug !== null &&
      !isValidExactEndpointSlug(backupExactSlug)) ||
    (ttlDays !== undefined && !isSafeIntRange(ttlDays, 1, 90)) ||
    (rawSchemaVersion !== undefined && rawSchemaVersion !== 'v1' && rawSchemaVersion !== 'v2') ||
    typeof stepUpConfirmed !== 'boolean' ||
    !isTrimmedString(reason, 1, 500)
  ) {
    return jsonNoStore(400, { error: 'invalid_request' });
  }

  const effectiveSchemaVersion: TutorSchemaVersion = rawSchemaVersion === 'v2' ? 'v2' : 'v1';
  const effectiveSchemaFingerprint =
    effectiveSchemaVersion === 'v2'
      ? STRICT_SCHEMA_V2_FINGERPRINT_SHA256
      : STRICT_SCHEMA_FINGERPRINT_SHA256;
  const effectivePromptContractVersion =
    effectiveSchemaVersion === 'v2' ? PROMPT_CONTRACT_VERSION_V2 : PROMPT_CONTRACT_VERSION_V1;

  // P0: Load authoritative provider & modelRevision strictly from `course_ai.endpoint_approvals` via DB RPC.
  const overviewRes = await supabase.rpc('course_ai_admin_overview', { p_environment: 'local' });
  if (
    overviewRes.error ||
    !overviewRes.data ||
    typeof overviewRes.data !== 'object' ||
    Array.isArray(overviewRes.data)
  ) {
    return mapRpcResponse(overviewRes.data, overviewRes.error, 200);
  }
  const overviewEndpoints = (overviewRes.data as { endpoints?: unknown }).endpoints;
  if (!Array.isArray(overviewEndpoints)) {
    return jsonNoStore(503, { error: 'temporarily_unavailable' });
  }
  const dbEndpoint = overviewEndpoints.find(
    (item): item is Record<string, unknown> =>
      Boolean(item && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>).endpointId === endpointId),
  );
  if (!dbEndpoint) {
    return jsonNoStore(404, { error: 'not_found' });
  }
  const dbProvider = typeof dbEndpoint.provider === 'string' ? dbEndpoint.provider.trim() : '';
  const dbModelRevision =
    typeof dbEndpoint.modelRevision === 'string' ? dbEndpoint.modelRevision.trim() : '';
  if (!dbProvider || !dbModelRevision) {
    return jsonNoStore(503, { error: 'temporarily_unavailable' });
  }
  if (
    (typeof clientProvider === 'string' && clientProvider !== dbProvider) ||
    (typeof clientModelRevision === 'string' && clientModelRevision !== dbModelRevision)
  ) {
    return jsonNoStore(409, { error: 'endpoint_metadata_mismatch' });
  }
  if (FORBIDDEN_MODEL_REVISION_RE.test(dbModelRevision)) {
    return jsonNoStore(422, {
      error: 'validation_failed',
      errors: ['forbidden_model_revision_slug'],
    });
  }

  const openRouterApiKey =
    deps.openRouterApiKey !== undefined
      ? deps.openRouterApiKey
      : (process.env.OPENROUTER_API_KEY ?? '').trim() || null;
  const serviceRpc = deps.getServiceRpcClient
    ? deps.getServiceRpcClient()
    : createDefaultServiceRpcClient();
  if (!openRouterApiKey || !serviceRpc) {
    return jsonNoStore(503, { error: 'qualification_service_unconfigured' });
  }

  // Server-verify exactEndpointSlug & derive safetyRetention / supportedParameters / contextLength from live ZDR catalog.
  const catalog = await fetchZdrCatalogForModel({
    fetchImpl,
    validatedOrigin,
    modelRevision: dbModelRevision,
    signal,
  });
  if (!catalog.ok) {
    return jsonNoStore(catalog.status, {
      error: catalog.error,
      ...(catalog.httpStatus !== undefined ? { httpStatus: catalog.httpStatus } : {}),
    });
  }
  const matchedCatalog = catalog.endpoints.find(
    (ep) =>
      ep.exactEndpointSlug === exactEndpointSlug &&
      ep.providerName.toLowerCase() === dbProvider.toLowerCase(),
  );
  if (!matchedCatalog) {
    return jsonNoStore(422, {
      error: 'validation_failed',
      errors: ['zdr_endpoint_slug_not_found'],
    });
  }

  const nowFn = deps.now ?? (() => new Date());
  const periodKey = currentUtcPeriodKey(nowFn());
  const matrixNonce = randomUUID();
  const effectiveSupportsTemp = matchedCatalog.supportsTemperature;
  const effectiveSupportsReasoning = matchedCatalog.supportsReasoning;
  const effectiveContextLength = matchedCatalog.contextLength;
  const effectiveSafetyRetention = matchedCatalog.safetyRetention;
  const cleanSupportedParams = [...matchedCatalog.supportedParameters].slice(0, 32);
  const effectiveVerifiedZdr: VerifiedZdrStatus =
    (verifiedZdrStatus as VerifiedZdrStatus | undefined) ?? 'standard_zdr';
  const effectiveByok = (byokPrivatePolicy as string | undefined) ?? 'none';
  const effectiveTtlDays = typeof ttlDays === 'number' ? ttlDays : 30;
  const backupResilience = evaluateBackupResilience(
    exactEndpointSlug,
    typeof backupExactSlug === 'string' ? backupExactSlug : null,
  );

  let runId: string | null = null;
  const outcomes: QualificationProbeOutcome[] = [];

  for (const probeKey of PROBE_KEYS) {
    if (signal.aborted) {
      return jsonNoStore(504, { error: 'qualification_timeout', runId, probes: outcomes });
    }

    // Step 1: Authenticated admin authorization + live aal2 + kill switches + DB 5/min rate limit (F09).
    const authRes = await supabase.rpc('course_ai_admin_authorize_probe_request', {
      p_endpoint_id: endpointId,
      p_step_up_confirmed: stepUpConfirmed,
      p_reason: `${reason} [${probeKey}]`.slice(0, 500),
    });
    if (
      authRes.error ||
      !authRes.data ||
      typeof authRes.data !== 'object' ||
      Array.isArray(authRes.data) ||
      'error' in (authRes.data as Record<string, unknown>)
    ) {
      return mapRpcResponse(authRes.data, authRes.error, 200);
    }
    const actorUserId = (authRes.data as { actorUserId?: unknown }).actorUserId;
    if (typeof actorUserId !== 'string' || actorUserId.length === 0) {
      return jsonNoStore(503, { error: 'temporarily_unavailable' });
    }

    // Step 2: Build deterministic synthetic probe body from DB modelRevision & atomically reserve <= $0.03 via service_role.
    const def = QUALIFICATION_PROBES[probeKey];
    const requestBody = buildProbeChatBody({
      probeKey,
      modelRevision: dbModelRevision,
      exactEndpointSlug,
      supportsTemperature: effectiveSupportsTemp,
      supportsReasoningEffort: effectiveSupportsReasoning,
      useStrictSchema: def.useStrictSchema,
      schemaVersion: effectiveSchemaVersion,
    });
    const serializedBody = JSON.stringify(requestBody);
    const payloadSha256 = sha256Hex(serializedBody);
    const estInputTokens = Math.max(120, Math.ceil(serializedBody.length / 3) + 600);
    const estOutputTokens = def.maxOutputTokens;
    const idempotencyKey = `qual:${matrixNonce}:${probeKey}`;

    const reserveRes = await serviceRpc.rpc('course_ai_service_reserve_admin_probe', {
      p_actor_user_id: actorUserId,
      p_endpoint_id: endpointId,
      p_period_key: periodKey,
      p_payload_sha256: payloadSha256,
      p_idempotency_key: idempotencyKey,
      p_est_input_tokens: estInputTokens,
      p_est_output_tokens: estOutputTokens,
    });
    if (
      reserveRes.error ||
      !reserveRes.data ||
      typeof reserveRes.data !== 'object' ||
      Array.isArray(reserveRes.data) ||
      'error' in (reserveRes.data as Record<string, unknown>)
    ) {
      return mapRpcResponse(reserveRes.data, reserveRes.error, 200);
    }
    const attemptId = (reserveRes.data as { attemptId?: unknown }).attemptId;
    if (typeof attemptId !== 'string' || attemptId.length === 0) {
      return jsonNoStore(503, { error: 'temporarily_unavailable' });
    }

    // Step 3: Dispatch strict-ZDR synthetic probe & isolate transport/settlement from post-settlement validation (P1).
    const probeStartedMs = performance.now();
    const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(PROBE_FETCH_TIMEOUT_MS)]);

    type TransportPhase =
      | { readonly kind: 'transport_error'; readonly latencyMs: number }
      | { readonly kind: 'http_non_200'; readonly httpStatus: number; readonly retryAfterSec: number | null; readonly latencyMs: number }
      | { readonly kind: 'body_error'; readonly latencyMs: number }
      | { readonly kind: 'http_200'; readonly rawText: string; readonly latencyMs: number };

    let phase: TransportPhase;
    try {
      const httpRes = await fetchImpl(`${validatedOrigin}/api/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${openRouterApiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'HTTP-Referer': 'https://getstudy.app',
          'X-Title': 'GetStudy AI Qualifier',
        },
        body: serializedBody,
        redirect: 'error',
        signal: probeSignal,
      });
      const latencyMs = Math.max(1, Math.round(performance.now() - probeStartedMs));
      if (httpRes.status !== 200) {
        const retryAfterSec = extractRetryAfterSeconds(httpRes);
        await httpRes.body?.cancel().catch(() => undefined);
        phase = { kind: 'http_non_200', httpStatus: httpRes.status, retryAfterSec, latencyMs };
      } else {
        let rawText: string | null = null;
        try {
          rawText = await readBoundedResponseText(httpRes, PROBE_RESPONSE_MAX_BYTES);
        } catch {
          rawText = null;
        }
        phase =
          rawText === null
            ? { kind: 'body_error', latencyMs }
            : { kind: 'http_200', rawText, latencyMs };
      }
    } catch {
      const latencyMs = Math.max(1, Math.round(performance.now() - probeStartedMs));
      phase = { kind: 'transport_error', latencyMs };
    }

    let outcome: QualificationProbeOutcome;
    let settlementFailed = false;

    if (phase.kind === 'transport_error') {
      const settle = await settleProbeSafely(serviceRpc, {
        p_attempt_id: attemptId,
        p_receipt_id: null,
        p_input_tokens: 0,
        p_output_tokens: 0,
        p_outcome: 'uncertain',
        p_http_status: null,
      });
      settlementFailed = !settle.ok;
      outcome = {
        key: probeKey,
        passed: false,
        attemptId,
        receiptId: null,
        latencyMs: phase.latencyMs,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        tokensPerSec: null,
        strictSchemaAccepted: false,
        temperatureOmitted: !effectiveSupportsTemp,
        servedProvider: null,
        servedModelRevision: null,
        providerDrift: false,
        modelRevisionDrift: false,
        schemaOverheadTokens: 0,
        billedMicroUsd: 0,
        failureCode: settlementFailed ? 'ledger_settle_failed' : 'transport_timeout_or_uncertain_outcome',
      };
    } else if (phase.kind === 'http_non_200') {
      const isProvenUnbilled = UNBILLED_HTTP_STATUSES.has(phase.httpStatus);
      const settle = await settleProbeSafely(serviceRpc, {
        p_attempt_id: attemptId,
        p_receipt_id: null,
        p_input_tokens: 0,
        p_output_tokens: 0,
        p_outcome: isProvenUnbilled ? 'failed_unbilled' : 'uncertain',
        p_http_status: phase.httpStatus,
        p_retry_after_sec: phase.retryAfterSec,
      });
      settlementFailed = !settle.ok;
      outcome = {
        key: probeKey,
        passed: false,
        attemptId,
        receiptId: null,
        latencyMs: phase.latencyMs,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        tokensPerSec: null,
        strictSchemaAccepted: false,
        temperatureOmitted: !effectiveSupportsTemp,
        servedProvider: null,
        servedModelRevision: null,
        providerDrift: false,
        modelRevisionDrift: false,
        schemaOverheadTokens: 0,
        billedMicroUsd: 0,
        failureCode: settlementFailed
          ? 'ledger_settle_failed'
          : isProvenUnbilled
            ? `provider_http_${phase.httpStatus}`
            : `provider_http_${phase.httpStatus}_uncertain`,
      };
    } else if (phase.kind === 'body_error') {
      const settle = await settleProbeSafely(serviceRpc, {
        p_attempt_id: attemptId,
        p_receipt_id: null,
        p_input_tokens: 0,
        p_output_tokens: 0,
        p_outcome: 'uncertain',
        p_http_status: 200,
      });
      settlementFailed = !settle.ok;
      outcome = {
        key: probeKey,
        passed: false,
        attemptId,
        receiptId: null,
        latencyMs: phase.latencyMs,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        tokensPerSec: null,
        strictSchemaAccepted: false,
        temperatureOmitted: !effectiveSupportsTemp,
        servedProvider: null,
        servedModelRevision: null,
        providerDrift: false,
        modelRevisionDrift: false,
        schemaOverheadTokens: 0,
        billedMicroUsd: 0,
        failureCode: settlementFailed ? 'ledger_settle_failed' : 'oversized_or_unreadable_200_body',
      };
    } else {
      let payload: Record<string, unknown> | null = null;
      try {
        const p = JSON.parse(phase.rawText);
        if (p && typeof p === 'object' && !Array.isArray(p)) {
          payload = p as Record<string, unknown>;
        }
      } catch {
        payload = null;
      }

      const rawGenId = typeof payload?.id === 'string' ? payload.id.trim() : '';
      const generationId =
        rawGenId.length >= 1 && rawGenId.length <= 160 && !CONTROL_CHAR_RE.test(rawGenId)
          ? rawGenId
          : null;
      const usage =
        payload?.usage && typeof payload.usage === 'object' && !Array.isArray(payload.usage)
          ? (payload.usage as Record<string, unknown>)
          : null;
      const promptTokens = isValidPgNonNegativeInt(usage?.prompt_tokens) ? (usage!.prompt_tokens as number) : null;
      const completionTokens = isValidPgNonNegativeInt(usage?.completion_tokens)
        ? (usage!.completion_tokens as number)
        : null;
      const compDetails =
        usage?.completion_tokens_details &&
        typeof usage.completion_tokens_details === 'object' &&
        !Array.isArray(usage.completion_tokens_details)
          ? (usage.completion_tokens_details as Record<string, unknown>)
          : null;
      const reasoningTokens = isValidPgNonNegativeInt(compDetails?.reasoning_tokens)
        ? (compDetails!.reasoning_tokens as number)
        : 0;
      const promptDetails =
        usage?.prompt_tokens_details &&
        typeof usage.prompt_tokens_details === 'object' &&
        !Array.isArray(usage.prompt_tokens_details)
          ? (usage.prompt_tokens_details as Record<string, unknown>)
          : null;
      const cachedTokens = isValidPgNonNegativeInt(promptDetails?.cached_tokens)
        ? (promptDetails!.cached_tokens as number)
        : null;
      const reportedMicroUsd = parseMicroUsd(usage?.cost);
      const rawServedProvider = typeof payload?.provider === 'string' ? payload.provider.trim() : '';
      const servedProvider =
        rawServedProvider.length >= 1 && rawServedProvider.length <= 120 && !CONTROL_CHAR_RE.test(rawServedProvider)
          ? rawServedProvider
          : null;
      const rawServedModel = typeof payload?.model === 'string' ? payload.model.trim() : '';
      const servedModel =
        rawServedModel.length >= 1 && rawServedModel.length <= 160 && !CONTROL_CHAR_RE.test(rawServedModel)
          ? rawServedModel
          : null;

      if (!generationId || promptTokens === null || completionTokens === null) {
        const settle = await settleProbeSafely(serviceRpc, {
          p_attempt_id: attemptId,
          p_receipt_id: generationId,
          p_input_tokens: 0,
          p_output_tokens: 0,
          p_outcome: 'uncertain',
          p_http_status: 200,
        });
        settlementFailed = !settle.ok;
        outcome = {
          key: probeKey,
          passed: false,
          attemptId,
          receiptId: generationId,
          latencyMs: phase.latencyMs,
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          tokensPerSec: null,
          strictSchemaAccepted: false,
          temperatureOmitted: !effectiveSupportsTemp,
          servedProvider,
          servedModelRevision: servedModel,
          providerDrift: false,
          modelRevisionDrift: false,
          schemaOverheadTokens: 0,
          billedMicroUsd: 0,
          failureCode: settlementFailed ? 'ledger_settle_failed' : 'missing_generation_id_or_usage',
        };
      } else {
        const settle = await settleProbeSafely(serviceRpc, {
          p_attempt_id: attemptId,
          p_receipt_id: generationId,
          p_input_tokens: promptTokens,
          p_output_tokens: completionTokens,
          p_outcome: 'settled',
          p_http_status: 200,
          p_retry_after_sec: null,
          p_reported_micro_usd: reportedMicroUsd,
          p_served_model_revision: servedModel,
          p_cached_input_tokens: cachedTokens,
          p_reasoning_output_tokens: reasoningTokens,
          p_served_provider: servedProvider,
        });
        if (!settle.ok) {
          settlementFailed = true;
          outcome = {
            key: probeKey,
            passed: false,
            attemptId,
            receiptId: generationId,
            latencyMs: phase.latencyMs,
            inputTokens: promptTokens,
            outputTokens: completionTokens,
            reasoningTokens,
            tokensPerSec: null,
            strictSchemaAccepted: false,
            temperatureOmitted: !effectiveSupportsTemp,
            servedProvider,
            servedModelRevision: servedModel,
            providerDrift: false,
            modelRevisionDrift: false,
            schemaOverheadTokens: 0,
            billedMicroUsd: 0,
            failureCode: 'ledger_settle_failed',
          };
        } else {
          const settledMicroUsd =
            typeof settle.data?.settledMicroUsd === 'number' ||
            typeof settle.data?.settledMicroUsd === 'string'
              ? Number(settle.data.settledMicroUsd)
              : reportedMicroUsd ?? 0;

          const dbReportedDrift = settle.data?.providerDrift === true;
          const providerDrift =
            dbReportedDrift ||
            (servedProvider !== null && servedProvider.toLowerCase() !== dbProvider.toLowerCase());
          const modelRevisionDrift =
            servedModel !== null && servedModel.toLowerCase() !== dbModelRevision.toLowerCase();

          // Post-settlement validation runs isolated so a validation error NEVER triggers re-settlement.
          let failureCode: string | null = null;
          try {
            const firstChoice = Array.isArray(payload?.choices) ? payload?.choices[0] : null;
            const finishReason =
              firstChoice && typeof firstChoice === 'object' && !Array.isArray(firstChoice)
                ? (firstChoice as { finish_reason?: unknown }).finish_reason
                : null;
            const message =
              firstChoice &&
              typeof firstChoice === 'object' &&
              !Array.isArray(firstChoice) &&
              (firstChoice as { message?: unknown }).message &&
              typeof (firstChoice as { message?: unknown }).message === 'object'
                ? (firstChoice as { message: Record<string, unknown> }).message
                : null;
            const rawContent = typeof message?.content === 'string' ? message.content : '';

            if (providerDrift) {
              failureCode = 'provider_drift_blocked';
            } else if (modelRevisionDrift) {
              failureCode = 'model_revision_drift_blocked';
            } else if (finishReason === 'length') {
              failureCode = 'truncated_output';
            } else {
              const check = validateProbeOutput(
                probeKey,
                rawContent,
                def.useStrictSchema,
                effectiveSchemaVersion,
              );
              if (!check.ok) failureCode = check.failureCode;
            }
          } catch {
            failureCode = 'draft_validation_failed';
          }

          const tokensPerSec =
            completionTokens > 0 && phase.latencyMs > 0
              ? Math.min(10_000, Math.round((completionTokens * 1000) / phase.latencyMs))
              : null;

          outcome = {
            key: probeKey,
            passed: failureCode === null,
            attemptId,
            receiptId: generationId,
            latencyMs: phase.latencyMs,
            inputTokens: promptTokens,
            outputTokens: completionTokens,
            reasoningTokens,
            tokensPerSec,
            strictSchemaAccepted: def.useStrictSchema && failureCode === null,
            temperatureOmitted: !effectiveSupportsTemp,
            servedProvider,
            servedModelRevision: servedModel,
            providerDrift,
            modelRevisionDrift,
            schemaOverheadTokens: (() => {
              const sentPrompts = resolveProbePrompts(probeKey, effectiveSchemaVersion);
              return Math.max(
                0,
                promptTokens -
                  Math.ceil((sentPrompts.systemPrompt.length + sentPrompts.userPrompt.length) / 3),
              );
            })(),
            billedMicroUsd: Number.isFinite(settledMicroUsd) ? settledMicroUsd : 0,
            failureCode,
          };
        }
      }
    }

    outcomes.push(outcome);

    // Step 4: Record server-verified probe result into server-owned `endpoint_qualification_runs` (A02 / F08).
    const stageRes: { readonly data: unknown; readonly error: { readonly message?: string } | null } =
      effectiveSchemaVersion === 'v2'
        ? await serviceRpc.rpc('course_ai_service_record_qualification_probe_v2', {
            p_run_id: runId,
            p_endpoint_id: endpointId,
            p_actor_user_id: actorUserId,
            p_probe_key: probeKey,
            p_probe_result: outcome,
            p_exact_endpoint_slug: exactEndpointSlug,
            p_region_or_tier: typeof regionOrTier === 'string' ? regionOrTier : null,
            p_safety_retention: effectiveSafetyRetention,
            p_schema_fingerprint: effectiveSchemaFingerprint,
            p_verified_zdr_status: effectiveVerifiedZdr,
            p_account_guardrail_id: typeof accountGuardrailId === 'string' ? accountGuardrailId : null,
            p_byok_private_policy: effectiveByok,
            p_schema_version: effectiveSchemaVersion,
            p_prompt_contract_version: effectivePromptContractVersion,
          })
        : await serviceRpc.rpc('course_ai_service_record_qualification_probe', {
            p_run_id: runId,
            p_endpoint_id: endpointId,
            p_actor_user_id: actorUserId,
            p_probe_key: probeKey,
            p_probe_result: outcome,
            p_exact_endpoint_slug: exactEndpointSlug,
            p_region_or_tier: typeof regionOrTier === 'string' ? regionOrTier : null,
            p_safety_retention: effectiveSafetyRetention,
            p_schema_fingerprint: effectiveSchemaFingerprint,
            p_verified_zdr_status: effectiveVerifiedZdr,
            p_account_guardrail_id: typeof accountGuardrailId === 'string' ? accountGuardrailId : null,
            p_byok_private_policy: effectiveByok,
          });
    if (
      stageRes.error ||
      !stageRes.data ||
      typeof stageRes.data !== 'object' ||
      Array.isArray(stageRes.data) ||
      'error' in (stageRes.data as Record<string, unknown>)
    ) {
      return mapRpcResponse(stageRes.data, stageRes.error, 200);
    }
    const returnedRunId = (stageRes.data as { runId?: unknown }).runId;
    if (typeof returnedRunId === 'string') {
      runId = returnedRunId;
    }

    if (settlementFailed) {
      return jsonNoStore(503, {
        error: 'ledger_settle_failed',
        runId,
        failedProbe: probeKey,
        probes: outcomes,
        backupResilience,
      });
    }

    if (!outcome.passed) {
      return jsonNoStore(200, {
        mode: 'run_matrix',
        qualified: false,
        runId,
        failedProbe: probeKey,
        probes: outcomes,
        backupResilience,
      });
    }
  }

  // Step 5: All 3 server-verified probes passed — derive capabilityProfile & mint immutable receipt (F04).
  const capabilityProfile = buildCapabilityProfileFromProbes({
    probe1: outcomes[0]!,
    probe2: outcomes[1]!,
    probe3: outcomes[2]!,
    supportsTemperature: effectiveSupportsTemp,
    supportsReasoningEffort: effectiveSupportsReasoning,
    contextLength: effectiveContextLength,
  });

  const mintRpcName =
    effectiveSchemaVersion === 'v2'
      ? 'course_ai_service_mint_qualification_receipt_v2'
      : 'course_ai_service_mint_qualification_receipt';
  const mintRes = await serviceRpc.rpc(mintRpcName, {
    p_run_id: runId,
    p_capability_profile: capabilityProfile,
    p_supported_parameters: cleanSupportedParams,
    p_reasoning_behavior: {
      reasoningMode: capabilityProfile.reasoningMode,
      reasoningEffortSupported: capabilityProfile.reasoningEffortSupported,
      minReasoningBudgetTokens: capabilityProfile.minReasoningBudgetTokens,
      maxReasoningTokensObserved: Math.max(...outcomes.map((o) => o.reasoningTokens)),
    },
    p_financial_limits: {
      maxProbeMicroUsd: 30_000,
      totalProbeMatrixMicroUsd: outcomes.reduce((sum, o) => sum + o.billedMicroUsd, 0),
    },
    p_probe_matrix_summary: {
      probeCount: 3,
      allPassed: true,
      schemaVersion: effectiveSchemaVersion,
      promptContractVersion: effectivePromptContractVersion,
      measuredTokensPerSec: capabilityProfile.measuredTokensPerSec,
      p95LatencyMs: Math.max(...outcomes.map((o) => o.latencyMs)),
      totalBilledMicroUsd: outcomes.reduce((sum, o) => sum + o.billedMicroUsd, 0),
    },
    p_ttl_days: effectiveTtlDays,
  });
  if (
    mintRes.error ||
    !mintRes.data ||
    typeof mintRes.data !== 'object' ||
    Array.isArray(mintRes.data) ||
    'error' in (mintRes.data as Record<string, unknown>)
  ) {
    return mapRpcResponse(mintRes.data, mintRes.error, 200);
  }

  return jsonNoStore(200, {
    mode: 'run_matrix',
    qualified: true,
    schemaVersion: effectiveSchemaVersion,
    promptContractVersion: effectivePromptContractVersion,
    runId,
    receipt: mintRes.data,
    capabilityProfile,
    probes: outcomes,
    backupResilience,
  });
}
