import { canRolePerform, validateStudioConfig } from '../studio.ts';
import {
  ALLOWED_CONTROLS,
  ALLOWED_ENVS,
  NO_STORE_HEADERS,
  PG_INT32_MAX,
  SHA256_HEX_RE,
  formatAuditExportCsv,
  isCanonicalUuid,
  isSafeIntRange,
  isTrimmedString,
  jsonNoStore,
  mapRpcResponse,
  parseStrictPositiveIntParam,
  readBoundedJsonBody,
  requireEmptyBody,
  requiredPermissionFor,
  type AdminStudioAction,
  type AuditExportRow,
  type StudioHandlerContext,
} from './shared.ts';

export type ConfigStudioAction = Extract<
  AdminStudioAction,
  {
    kind:
      | 'list_revisions'
      | 'create_draft'
      | 'update_draft'
      | 'validate_draft'
      | 'publish_revision'
      | 'rollback_config'
      | 'set_emergency_control'
      | 'audit_export';
  }
>;

export async function handleConfigStudioAction(
  ctx: StudioHandlerContext,
  action: ConfigStudioAction,
): Promise<Response> {
  const { request, url, signal, supabase, actorRole } = ctx;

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
  }
}
