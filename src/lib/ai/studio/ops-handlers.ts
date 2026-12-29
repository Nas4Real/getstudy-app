import { isValidExactEndpointSlug } from '../endpoint-capabilities.ts';
import { canRolePerform } from '../studio.ts';
import {
  ALLOWED_CAPABILITY_CLASSES,
  ALLOWED_ENDPOINT_STATUSES,
  ALLOWED_ENDPOINT_TRANSITIONS,
  ALLOWED_MODALITIES,
  ALLOWED_RECONCILE_STATES,
  CONTROL_CHAR_RE,
  ENDPOINT_ID_RE,
  FORBIDDEN_MODEL_REVISION_RE,
  PERIOD_KEY_RE,
  PG_INT32_MAX,
  isCanonicalUuid,
  isSafeIntRange,
  isTrimmedString,
  isValidIsoTimestamptz,
  jsonNoStore,
  mapRpcResponse,
  parseStrictPositiveIntParam,
  readBoundedJsonBody,
  requiredPermissionFor,
  type AdminStudioAction,
  type StudioHandlerContext,
} from './shared.ts';

export type OpsStudioAction = Extract<
  AdminStudioAction,
  {
    kind:
      | 'upsert_endpoint'
      | 'set_endpoint_status'
      | 'set_budget_policy'
      | 'list_uncertain_attempts'
      | 'reconcile_attempt';
  }
>;

export async function handleOpsStudioAction(
  ctx: StudioHandlerContext,
  action: OpsStudioAction,
): Promise<Response> {
  const { request, url, signal, supabase, actorRole } = ctx;

  switch (action.kind) {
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
        exactEndpointSlug,
        safetyRetention,
        qualificationReceiptId,
      } = parsed.value;
      const usesV2 =
        exactEndpointSlug !== undefined ||
        safetyRetention !== undefined ||
        qualificationReceiptId !== undefined;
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
        !isTrimmedString(reason, 1, 500) ||
        (exactEndpointSlug !== undefined &&
          exactEndpointSlug !== null &&
          !isValidExactEndpointSlug(exactEndpointSlug)) ||
        (safetyRetention !== undefined &&
          safetyRetention !== null &&
          typeof safetyRetention !== 'boolean') ||
        (qualificationReceiptId !== undefined &&
          qualificationReceiptId !== null &&
          !isCanonicalUuid(qualificationReceiptId))
      ) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      if (/\s/.test(modelRevision)) {
        return jsonNoStore(422, {
          error: 'validation_failed',
          errors: ['invalid_model_revision_slug'],
        });
      }
      if (FORBIDDEN_MODEL_REVISION_RE.test(modelRevision)) {
        return jsonNoStore(422, {
          error: 'validation_failed',
          errors: ['forbidden_model_revision_slug'],
        });
      }
      const rpcName = usesV2 ? 'course_ai_admin_upsert_endpoint_v2' : 'course_ai_admin_upsert_endpoint';
      const rpcArgs: Record<string, unknown> = {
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
        ...(usesV2
          ? {
              p_exact_endpoint_slug: exactEndpointSlug ?? null,
              p_safety_retention: safetyRetention ?? null,
              p_qualification_receipt_id: qualificationReceiptId ?? null,
            }
          : {}),
      };
      const { data, error } = await supabase.rpc(rpcName, rpcArgs);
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
  }
}
