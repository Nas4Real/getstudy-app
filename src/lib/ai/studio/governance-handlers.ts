import { canRolePerform } from '../studio.ts';
import { computeAiRuntimeContractSha256 } from '../runtime-contract.ts';
import {
  ALLOWED_APPROVAL_DECISIONS,
  ALLOWED_ENVS,
  ALLOWED_EVAL_METRICS_KEYS,
  ALLOWED_RELEASE_POSTURES,
  CORPUS_ID_RE,
  SCORER_VERSION_RE,
  SHA256_HEX_RE,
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

export type GovernanceStudioAction = Extract<
  AdminStudioAction,
  {
    kind:
      | 'list_release_governance'
      | 'record_evaluation_run'
      | 'record_release_approval'
      | 'set_release_posture'
      | 'set_canary_account';
  }
>;

export async function handleGovernanceStudioAction(
  ctx: StudioHandlerContext,
  action: GovernanceStudioAction,
): Promise<Response> {
  const { request, url, signal, supabase, actorRole } = ctx;

  switch (action.kind) {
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

    case 'set_release_posture': {
      if (
        !canRolePerform(actorRole, 'ai.emergency.disable') &&
        !canRolePerform(actorRole, 'ai.config.publish')
      ) {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      const parsed = await readBoundedJsonBody(request, signal);
      if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
      const {
        environment,
        posture,
        stepUpConfirmed,
        reason,
        evaluationRunId: rawEvalId,
        commercialHostingAttested: rawCommercial,
        killSwitchDrillAttested: rawKillDrill,
      } = parsed.value;
      const evaluationRunId =
        rawEvalId === undefined || rawEvalId === null || rawEvalId === '' ? null : rawEvalId;
      const commercialHostingAttested = rawCommercial === undefined ? false : rawCommercial;
      const killSwitchDrillAttested = rawKillDrill === undefined ? false : rawKillDrill;
      if (
        typeof environment !== 'string' ||
        !ALLOWED_ENVS.has(environment) ||
        typeof posture !== 'string' ||
        !ALLOWED_RELEASE_POSTURES.has(posture) ||
        typeof stepUpConfirmed !== 'boolean' ||
        !isTrimmedString(reason, 1, 500) ||
        (evaluationRunId !== null && !isCanonicalUuid(evaluationRunId)) ||
        typeof commercialHostingAttested !== 'boolean' ||
        typeof killSwitchDrillAttested !== 'boolean'
      ) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      if (posture === 'GO' && actorRole !== 'owner') {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      const isEmergencyDisable = posture === 'NO_GO';
      if (!canRolePerform(actorRole, requiredPermissionFor(action, isEmergencyDisable))) {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      // Server-computed stable runtime contract digest (F14) — client never supplies this hash.
      const runtimeContractSha256 = posture === 'GO' ? computeAiRuntimeContractSha256() : null;
      const { data, error } = await supabase.rpc('course_ai_admin_set_release_posture_v2', {
        p_environment: environment,
        p_posture: posture,
        p_step_up_confirmed: stepUpConfirmed,
        p_reason: reason,
        p_runtime_contract_sha256: runtimeContractSha256,
        p_evaluation_run_id: evaluationRunId,
        p_commercial_hosting_attested: commercialHostingAttested,
        p_kill_switch_drill_attested: killSwitchDrillAttested,
      });
      return mapRpcResponse(data, error, 200);
    }

    case 'set_canary_account': {
      if (
        !canRolePerform(actorRole, 'ai.emergency.disable') &&
        !canRolePerform(actorRole, 'ai.config.publish')
      ) {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      const parsed = await readBoundedJsonBody(request, signal);
      if (!parsed.ok) return jsonNoStore(parsed.status, { error: parsed.error });
      const {
        environment,
        userId,
        enabled,
        stepUpConfirmed,
        reason,
        expiresAt: rawExpiresAt,
      } = parsed.value;
      const expiresAt =
        rawExpiresAt === undefined || rawExpiresAt === null || rawExpiresAt === ''
          ? null
          : rawExpiresAt;
      if (
        typeof environment !== 'string' ||
        !ALLOWED_ENVS.has(environment) ||
        !isCanonicalUuid(userId) ||
        typeof enabled !== 'boolean' ||
        typeof stepUpConfirmed !== 'boolean' ||
        !isTrimmedString(reason, 1, 500) ||
        (expiresAt !== null && !isValidIsoTimestamptz(expiresAt))
      ) {
        return jsonNoStore(400, { error: 'invalid_request' });
      }
      const isRevoke = enabled === false;
      if (!canRolePerform(actorRole, requiredPermissionFor(action, isRevoke))) {
        return jsonNoStore(403, { error: 'forbidden' });
      }
      const { data, error } = await supabase.rpc('course_ai_admin_set_canary_account', {
        p_environment: environment,
        p_user_id: userId,
        p_enabled: enabled,
        p_step_up_confirmed: stepUpConfirmed,
        p_reason: reason,
        p_expires_at: expiresAt,
      });
      return mapRpcResponse(data, error, 200);
    }
  }
}
