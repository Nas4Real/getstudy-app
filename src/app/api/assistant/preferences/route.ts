import {
  enforceAssistantRateLimitAndGate,
  requireAuthenticatedStudent,
} from '@/lib/ai/assistant-tools-auth';
import {
  NO_STORE_HEADERS,
  mapProposalRpcErrorStatus,
  readBoundedJsonBody,
  toolProblem,
  verifySameOriginMutation,
} from '@/lib/ai/assistant-tools-http';
import { verifyBotIdIfHosted } from '@/lib/security/botid-server';
import {
  DEFAULT_STUDENT_TUTOR_MEMORY,
  PersonalizationError,
  normalizeStudentMemoryRow,
  validateTutorMemoryInput,
  validateTutorProfileV2Input,
  validateUiPreferencesInput,
} from '@/lib/ai/personalization';
import {
  detectStudentContextFromChat,
  detectStudentContextFromWorkspace,
} from '@/lib/ai/student-context-detector';
import { withServerApiTelemetry } from '@/lib/observability-server';
import type { ApiTelemetryContext } from '@/lib/observability';

export const maxDuration = 10;

const MAX_BODY_BYTES = 16384;

function isMissingRpcError(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  return (
    err.code === 'PGRST202' ||
    err.code === '42883' ||
    Boolean(
      err.message &&
        /save_ai_tutor_profile_v[23]|save_ai_ui_preferences_v1|apply_detected_student_context|could not find the function/i.test(
          err.message,
        ),
    )
  );
}

/**
 * Strictly read-only preferences endpoint (zero DB writes).
 * When academicLevelSource is still 'default' and memory is enabled, returns an in-memory
 * workspace/timetable preview plus timetableSubjectCandidateCount without mutating DB state.
 */
async function handleGet(request: Request, telemetry: ApiTelemetryContext) {
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const { data, error } = await auth.client.rpc('get_ai_tutor_preferences');
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);

    let preferences = normalizeStudentMemoryRow(data);
    let timetableSubjectCandidateCount = 0;

    if (preferences.memoryEnabled !== false) {
      const workspaceSignals = await detectStudentContextFromWorkspace(auth.client);
      timetableSubjectCandidateCount = workspaceSignals.timetableSubjectCandidateCount;
      if (
        (preferences.academicLevelSource ?? 'default') === 'default' &&
        workspaceSignals.detected
      ) {
        const { data: revoked, error: revokedErr } = await auth.client.rpc('is_ai_memory_source_revoked', {
          p_source_key: workspaceSignals.detected.sourceKey,
        });
        if (!revokedErr && revoked === false) {
          preferences = {
            ...preferences,
            academicLevel: workspaceSignals.detected.academicLevel,
            academicLevelSource: 'auto_detected',
            detectedTrack: workspaceSignals.detected.detectedTrack,
            detectedSource: workspaceSignals.detected.detectedSource,
            detectedConfidence: workspaceSignals.detected.confidence,
          };
        }
      }
    }

    return Response.json(
      { preferences, timetableSubjectCandidateCount },
      { headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    if (!signal.aborted) {
      telemetry.captureError(err, 'assistant_preferences_get_exception');
    }
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

/**
 * CSRF-protected explicit context detection trigger (called after onboarding uploads save).
 */
async function handlePost(request: Request, telemetry: ApiTelemetryContext) {
  if (!verifySameOriginMutation(request)) {
    return toolProblem('csrf_origin_mismatch', 403);
  }
  const botDenied = await verifyBotIdIfHosted('assistant.preferences.post');
  if (botDenied) return botDenied;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const gateErr = await enforceAssistantRateLimitAndGate(auth.client, signal, { skipRateLimit: true });
    if (gateErr) return gateErr;

    const { data: prefData, error: prefErr } = await auth.client.rpc('get_ai_tutor_preferences');
    if (prefErr) return toolProblem('temporarily_unavailable', 503);
    if (prefData === null) return toolProblem('sign_in_required', 401);

    const current = normalizeStudentMemoryRow(prefData);
    if (current.memoryEnabled === false || current.academicLevelSource === 'user_override') {
      return Response.json(
        { preferences: current, detected: false },
        { headers: NO_STORE_HEADERS },
      );
    }

    const snapshot = await detectStudentContextFromWorkspace(auth.client);
    if (!snapshot.detected) {
      return Response.json(
        {
          preferences: current,
          detected: false,
          timetableSubjectCandidateCount: snapshot.timetableSubjectCandidateCount,
        },
        { headers: NO_STORE_HEADERS },
      );
    }

    const { data: applyData, error: applyErr } = await auth.client.rpc('apply_detected_student_context', {
      p_academic_level: snapshot.detected.academicLevel,
      p_detected_track: snapshot.detected.detectedTrack,
      p_detected_source: snapshot.detected.detectedSource,
      p_confidence: snapshot.detected.confidence,
      p_expected_epoch: current.privacyEpoch ?? 0,
      p_source_key: snapshot.detected.sourceKey,
    });
    if (applyErr && !isMissingRpcError(applyErr)) {
      return toolProblem('temporarily_unavailable', 503);
    }

    const { data: refreshed } = await auth.client.rpc('get_ai_tutor_preferences');
    const appliedObj = (applyData && typeof applyData === 'object' ? applyData : {}) as Record<string, unknown>;
    return Response.json(
      {
        preferences: refreshed ? normalizeStudentMemoryRow(refreshed) : current,
        detected: appliedObj.applied === true,
        timetableSubjectCandidateCount: snapshot.timetableSubjectCandidateCount,
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    if (!signal.aborted) {
      telemetry.captureError(err, 'assistant_preferences_post_exception');
    }
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

async function handlePut(request: Request, telemetry: ApiTelemetryContext) {
  if (!verifySameOriginMutation(request)) {
    return toolProblem('csrf_origin_mismatch', 403);
  }
  const botDenied = await verifyBotIdIfHosted('assistant.preferences.put');
  if (botDenied) return botDenied;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  const body = await readBoundedJsonBody(request, signal, MAX_BODY_BYTES);
  if (signal.aborted) return toolProblem('request_timeout', 504);
  if ('tooLarge' in body) return toolProblem('body_too_large', 413);
  if ('invalid' in body) return toolProblem('invalid_request', 400);

  const raw =
    body.value && typeof body.value === 'object' && !Array.isArray(body.value)
      ? (body.value as Record<string, unknown>)
      : null;
  if (!raw) return toolProblem('invalid_request', 400);

  const isUiPreferencesOnly = raw.uiPreferencesOnly === true;
  const isProfileV2 =
    !isUiPreferencesOnly &&
    (raw.profileV3 === true ||
      raw.profileV2 === true ||
      (raw.academicLevel !== undefined && raw.studyGoal === undefined && raw.studyNotes === undefined));

  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const gateErr = await enforceAssistantRateLimitAndGate(auth.client, signal, { skipRateLimit: true });
    if (gateErr) return gateErr;

    if (isUiPreferencesOnly) {
      let uiInput;
      try {
        uiInput = validateUiPreferencesInput(raw);
      } catch (err) {
        if (err instanceof PersonalizationError) return toolProblem(err.code, 400);
        return toolProblem('invalid_request', 400);
      }
      const uiRes = await auth.client.rpc('save_ai_ui_preferences_v1', {
        ...(uiInput.language ? { p_language: uiInput.language } : {}),
        ...(uiInput.depth ? { p_depth: uiInput.depth } : {}),
        ...(uiInput.teachingMode ? { p_teaching_mode: uiInput.teachingMode } : {}),
        ...(uiInput.examplesFrequency ? { p_examples_frequency: uiInput.examplesFrequency } : {}),
      });
      if (uiRes.error) {
        if (!isMissingRpcError(uiRes.error)) {
          return toolProblem('temporarily_unavailable', 503);
        }
        // Rolling-deploy compatibility (new-FE / old-DB before 20261229050000 runs — F05):
        const { data: currentRaw, error: currentErr } = await auth.client.rpc('get_ai_tutor_preferences');
        if (currentErr) return toolProblem('temporarily_unavailable', 503);
        if (currentRaw === null) return toolProblem('sign_in_required', 401);
        const current = normalizeStudentMemoryRow(currentRaw);
        if (current.memoryEnabled === false) {
          return toolProblem('memory_disabled', mapProposalRpcErrorStatus('memory_disabled'));
        }
        const { data: legacyPrefData, error: legacyPrefErr } = await auth.client.rpc('save_ai_tutor_preferences', {
          p_language: uiInput.language ?? current.language,
          p_depth: uiInput.depth ?? current.depth,
          p_course_first: current.courseFirst,
          p_study_goal: current.studyGoal,
          p_study_notes: current.studyNotes,
        });
        if (legacyPrefErr) return toolProblem('temporarily_unavailable', 503);
        if (legacyPrefData === null) return toolProblem('sign_in_required', 401);
        const merged = normalizeStudentMemoryRow(legacyPrefData);
        return Response.json(
          {
            preferences: {
              ...merged,
              ...(uiInput.teachingMode ? { teachingMode: uiInput.teachingMode } : {}),
              ...(uiInput.examplesFrequency ? { examplesFrequency: uiInput.examplesFrequency } : {}),
            },
            migrationPending: true,
          },
          { headers: NO_STORE_HEADERS },
        );
      }
      if (uiRes.data === null) return toolProblem('sign_in_required', 401);
      if (typeof uiRes.data === 'object' && uiRes.data !== null && 'error' in uiRes.data) {
        const errCode = String((uiRes.data as Record<string, unknown>).error);
        return toolProblem(errCode, mapProposalRpcErrorStatus(errCode));
      }
      return Response.json(
        { preferences: normalizeStudentMemoryRow(uiRes.data) },
        { headers: NO_STORE_HEADERS },
      );
    }

    if (isProfileV2) {
      let profileV2;
      try {
        profileV2 = validateTutorProfileV2Input(raw);
      } catch (err) {
        if (err instanceof PersonalizationError) return toolProblem(err.code, 400);
        return toolProblem('invalid_request', 400);
      }

      // Prefer additive 9-arg save_ai_tutor_profile_v3 (persisting language, depth, examples_frequency,
      // and academic_level_override) with automatic rolling-deploy fallback to save_ai_tutor_profile_v2.
      let profileRes = await auth.client.rpc('save_ai_tutor_profile_v3', {
        p_academic_level: profileV2.academicLevel,
        p_teaching_mode: profileV2.teachingMode,
        p_rigor_habits: [...profileV2.rigorHabits],
        p_auto_learn: profileV2.autoLearn,
        p_reset_level_auto: profileV2.resetLevelToAuto === true,
        ...(profileV2.language ? { p_language: profileV2.language } : {}),
        ...(profileV2.depth ? { p_depth: profileV2.depth } : {}),
        ...(profileV2.examplesFrequency ? { p_examples_frequency: profileV2.examplesFrequency } : {}),
        p_academic_level_override: profileV2.academicLevelOverride === true,
      });
      if (profileRes.error && isMissingRpcError(profileRes.error)) {
        profileRes = await auth.client.rpc('save_ai_tutor_profile_v2', {
          p_academic_level: profileV2.academicLevel,
          p_teaching_mode: profileV2.teachingMode,
          p_rigor_habits: [...profileV2.rigorHabits],
          p_auto_learn: profileV2.autoLearn,
          p_reset_level_auto: profileV2.resetLevelToAuto === true,
        });
      }
      const v2Res = profileRes;

      if (!v2Res.error) {
        if (v2Res.data === null) return toolProblem('sign_in_required', 401);
        if (typeof v2Res.data === 'object' && v2Res.data !== null && 'error' in v2Res.data) {
          const errCode = String((v2Res.data as Record<string, unknown>).error);
          return toolProblem(errCode, mapProposalRpcErrorStatus(errCode));
        }
        let nextPrefs = normalizeStudentMemoryRow(v2Res.data);
        if (profileV2.resetLevelToAuto === true) {
          const snapshot = await detectStudentContextFromWorkspace(auth.client);
          let candidate = snapshot.detected;
          if (!candidate && Array.isArray(raw.recentChatMessages)) {
            const recentMsgs = raw.recentChatMessages
              .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
              .slice(0, 6);
            for (const msg of recentMsgs) {
              const chatMatch = detectStudentContextFromChat(msg.slice(0, 400));
              if (chatMatch) {
                candidate = chatMatch;
                break;
              }
            }
          }
          if (candidate) {
            const { data: applyData } = await auth.client.rpc('apply_detected_student_context', {
              p_academic_level: candidate.academicLevel,
              p_detected_track: candidate.detectedTrack,
              p_detected_source: candidate.detectedSource,
              p_confidence: candidate.confidence,
              p_expected_epoch: nextPrefs.privacyEpoch ?? 0,
              p_source_key: candidate.sourceKey,
            });
            const applied = (applyData && typeof applyData === 'object' ? applyData : {}) as Record<string, unknown>;
            if (applied.applied === true) {
              const { data: refreshed } = await auth.client.rpc('get_ai_tutor_preferences');
              if (refreshed) nextPrefs = normalizeStudentMemoryRow(refreshed);
            }
          }
        }
        return Response.json(
          { preferences: nextPrefs },
          { headers: NO_STORE_HEADERS },
        );
      }

      if (!isMissingRpcError(v2Res.error)) {
        return toolProblem('temporarily_unavailable', 503);
      }

      const mappedDepth =
        profileV2.teachingMode === 'direct'
          ? 'concise'
          : profileV2.teachingMode === 'exam_rigor'
            ? 'detailed'
            : 'standard';
      const { data: legacyData, error: legacyErr } = await auth.client.rpc('save_ai_tutor_preferences', {
        p_language: 'fr',
        p_depth: mappedDepth,
        p_course_first: true,
        p_study_goal: '',
        p_study_notes: '',
      });
      if (legacyErr) return toolProblem('temporarily_unavailable', 503);
      if (legacyData === null) return toolProblem('sign_in_required', 401);
      const base = normalizeStudentMemoryRow(legacyData);
      return Response.json(
        {
          preferences: {
            ...base,
            academicLevel: profileV2.academicLevel,
            teachingMode: profileV2.teachingMode,
            rigorHabits: profileV2.rigorHabits,
            autoLearn: profileV2.autoLearn,
          },
          migrationPending: true,
        },
        { headers: NO_STORE_HEADERS },
      );
    }

    let validated;
    try {
      validated = validateTutorMemoryInput(raw);
    } catch (err) {
      if (err instanceof PersonalizationError) {
        return toolProblem(err.code, 400);
      }
      return toolProblem('invalid_request', 400);
    }

    const { data, error } = await auth.client.rpc('save_ai_tutor_preferences', {
      p_language: validated.language,
      p_depth: validated.depth,
      p_course_first: validated.courseFirst,
      p_study_goal: validated.studyGoal,
      p_study_notes: validated.studyNotes,
    });
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);
    if (typeof data === 'object' && data !== null && 'error' in data && typeof (data as Record<string, unknown>).error === 'string') {
      const errCode = String((data as Record<string, unknown>).error);
      return toolProblem(errCode, mapProposalRpcErrorStatus(errCode));
    }

    return Response.json(
      { preferences: normalizeStudentMemoryRow(data) },
      { headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    if (!signal.aborted) {
      telemetry.captureError(err, 'assistant_preferences_put_exception');
    }
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

async function handleDelete(request: Request, telemetry: ApiTelemetryContext) {
  if (!verifySameOriginMutation(request)) {
    return toolProblem('csrf_origin_mismatch', 403);
  }
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
  try {
    const auth = await requireAuthenticatedStudent(signal);
    if ('response' in auth) return auth.response;

    const { data, error } = await auth.client.rpc('clear_ai_tutor_preferences');
    if (error) return toolProblem('temporarily_unavailable', 503);
    if (data === null) return toolProblem('sign_in_required', 401);

    const record = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
    const privacyEpoch =
      typeof record.privacyEpoch === 'number' && Number.isInteger(record.privacyEpoch)
        ? record.privacyEpoch
        : 0;

    return Response.json(
      {
        cleared: true,
        privacyEpoch,
        preferences: {
          ...DEFAULT_STUDENT_TUTOR_MEMORY,
          academicLevel: 'licence' as const,
          academicLevelSource: 'default' as const,
          detectedTrack: '',
          detectedSource: '',
          detectedConfidence: 0,
          autoLearn: true,
          memoryEnabled: true,
          privacyEpoch,
        },
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    if (!signal.aborted) {
      telemetry.captureError(err, 'assistant_preferences_delete_exception');
    }
    return signal.aborted
      ? toolProblem('request_timeout', 504)
      : toolProblem('temporarily_unavailable', 503);
  }
}

export const GET = withServerApiTelemetry('assistant.preferences', 'get_preferences', handleGet, {
  routeTemplate: '/api/assistant/preferences',
});
export const POST = withServerApiTelemetry('assistant.preferences', 'detect_preferences', handlePost, {
  routeTemplate: '/api/assistant/preferences',
});
export const PUT = withServerApiTelemetry('assistant.preferences', 'save_preferences', handlePut, {
  routeTemplate: '/api/assistant/preferences',
});
export const DELETE = withServerApiTelemetry('assistant.preferences', 'clear_preferences', handleDelete, {
  routeTemplate: '/api/assistant/preferences',
});
