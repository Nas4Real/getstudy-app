/**
 * GetStudy Conversational Core v6 (PR 1) — Unified Turn Orchestrator.
 *
 * Implements the three central orchestration seams specified in v6 §3 & §5 without
 * introducing an agent framework:
 *   1. `resolveTurnPlan` — pure deterministic turn planning uniting route intent,
 *      server-owned working set & focus metadata, explicit vs retained attachments,
 *      topic shifts, and contextual clarification.
 *   2. `checkStaleWorkingSetPrecondition` — rejects stale multi-tab scope mutations
 *      before any paid inference work runs.
 *   3. `commitTurnWorkingSetAndFocus` (`finalizeTurn` state lifecycle) — unified CAS
 *      working-set & focus persistence across ALL routes (local calendar/tasks/profile,
 *      proposals, workflows, clarifications, course tutoring, and general tutoring),
 *      with automatic v1 rolling-deploy fallback and fresh server reload on CAS conflict
 *      (never merging a newer version number onto stale pre-turn scope!).
 */

import {
  detectMixedWorkspaceAndTutorPrompt,
  detectTurnCompositionCues,
  routeStudentChatIntent,
  type ChatWorkflowKind,
  type PedagogicalSkillId,
  type ResolvedTutorLanguage,
  type StudentChatIntent,
  type WorkspaceReadKind,
} from './chat-intent-router.ts';
import {
  parseWorkingSetRpcSnapshot,
  resolveStructuredConversationContext,
  toClientWorkingSetSummary,
  type ClarificationKind,
  type ClientWorkingSetSummary,
  type ConversationFocusDomain,
  type ConversationWorkingSetSnapshot,
  type ResolvedConversationContext,
  type WorkingSetAction,
} from './conversation-context-resolver.ts';

export type TurnIntent = 'chat' | 'teach' | 'workspace' | 'mixed' | 'clarify';

export type TurnTeachingGoal =
  | 'answer'
  | 'explain'
  | 'summarize'
  | 'practice'
  | 'solve'
  | 'hint'
  | 'check'
  | 'compare';

export type TurnEvidencePolicy = 'none' | 'related' | 'required' | 'exact_extract';

export type TurnReferenceKind =
  | 'new_scope'
  | 'previous_answer'
  | 'active_topic'
  | 'named_source'
  | 'unspecified';

export type AllowedOperationKind =
  | 'local_greeting'
  | 'local_profile_read'
  | 'workspace_read'
  | 'workspace_workflow'
  | 'workspace_proposal'
  | 'course_retrieval'
  | 'tutor_generate'
  | 'clarify_reply';

export interface AllowedOperation {
  readonly kind: AllowedOperationKind;
  readonly readKind?: WorkspaceReadKind;
  readonly workflowKind?: ChatWorkflowKind;
}

export interface TurnTeachingPlan {
  readonly goal: TurnTeachingGoal;
  readonly evidence: TurnEvidencePolicy;
  readonly reference: TurnReferenceKind;
  readonly depth: 'auto' | 'concise' | 'standard' | 'detailed';
}

export interface TurnPlan {
  readonly intent: TurnIntent;
  readonly legacyRouteIntent: StudentChatIntent;
  readonly language: ResolvedTutorLanguage;
  readonly workspaceReadKind?: WorkspaceReadKind;
  readonly workspaceQuery?: string;
  readonly tutorSubQuestion?: string;
  readonly workflowKind?: ChatWorkflowKind;
  readonly suggestedSkill?: PedagogicalSkillId;
  readonly teaching?: TurnTeachingPlan;
  readonly operations: readonly AllowedOperation[];
  readonly clarification?: ClarificationKind;
  readonly clarificationReply?: string;
  readonly contextResolution: ResolvedConversationContext;
  readonly plannerSource?: 'deterministic' | 'semantic_classifier';
  readonly reason: string;
}

export interface ResolveTurnPlanInput {
  readonly question: string;
  readonly explicitDocumentId?: string;
  readonly explicitDocumentTitle?: string | null;
  readonly explicitChapterId?: string;
  readonly explicitDocumentName?: string;
  readonly explicitAction?: WorkingSetAction;
  readonly allowGeneralFallback?: boolean;
  readonly workingSet?: ConversationWorkingSetSnapshot | null;
  readonly fallbackLanguage?: ResolvedTutorLanguage;
}

function mapFocusDomainForLocalRoute(
  intent: StudentChatIntent,
  workspaceReadKind?: WorkspaceReadKind,
): ConversationFocusDomain {
  if (intent === 'profile_self_query') return 'profile';
  if (intent === 'workspace_read') {
    if (workspaceReadKind === 'schedule') return 'calendar';
    if (workspaceReadKind === 'tasks') return 'tasks';
    if (workspaceReadKind === 'exams') return 'exams';
    if (workspaceReadKind === 'documents') return 'profile';
    return 'calendar';
  }
  if (intent === 'workspace_action') return 'proposal';
  if (intent === 'workspace_workflow') return 'workflow';
  return 'none';
}

export function focusDomainForTurnPlan(
  plan: TurnPlan,
  outcome: 'local' | 'course' | 'general' | 'clarify',
): ConversationFocusDomain {
  if (outcome === 'clarify') return 'clarify';
  if (outcome === 'course') return 'course';
  if (outcome === 'general') return 'general';
  return mapFocusDomainForLocalRoute(plan.legacyRouteIntent, plan.workspaceReadKind);
}

/**
 * Generates a concise, localized contextual clarification when a short vague follow-up
 * ("pas compris", "pourquoi ?", "ma fhemtech") immediately follows a local workspace turn
 * while a PDF chip is also retained in the composer.
 */
export function formatContextualClarificationReply(
  language: ResolvedTutorLanguage,
  previousFocusDomain: ConversationFocusDomain,
  availableDocTitle?: string,
): string {
  const docLabel = availableDocTitle?.trim();
  const focusFr =
    previousFocusDomain === 'calendar'
      ? 'ton emploi du temps'
      : previousFocusDomain === 'tasks'
        ? 'tes tâches'
        : previousFocusDomain === 'exams'
          ? 'tes examens'
          : 'la réponse précédente';
  const focusEn =
    previousFocusDomain === 'calendar'
      ? 'your schedule'
      : previousFocusDomain === 'tasks'
        ? 'your tasks'
        : previousFocusDomain === 'exams'
          ? 'your exams'
          : 'the previous answer';
  const focusAr =
    previousFocusDomain === 'calendar'
      ? 'جدول حصصك'
      : previousFocusDomain === 'tasks'
        ? 'مهامك'
        : previousFocusDomain === 'exams'
          ? 'امتحاناتك'
          : 'الإجابة السابقة';

  if (language === 'fr') {
    return docLabel
      ? `Tu veux des précisions sur ${focusFr} que je viens d’afficher, ou sur ton document « ${docLabel} » ? Dis-moi simplement quelle partie ou quelle page expliquer.`
      : `De quelle partie de ${focusFr} veux-tu que je donne plus de détails ?`;
  }
  if (language === 'ar') {
    return docLabel
      ? `هل تقصد توضيحاً حول ${focusAr} الذي عرضته للتو، أم حول ملف «${docLabel}»؟ أخبرني بالجزء أو الصفحة التي تريد شرحها.`
      : `ما الجزء الذي تريد توضيحه بخصوص ${focusAr}؟`;
  }
  return docLabel
    ? `Do you mean ${focusEn} I just showed, or a specific part of “${docLabel}”? Let me know which part or page you want explained.`
    : `Which part of ${focusEn} would you like me to clarify?`;
}

function inferTeachingGoal(
  question: string,
  suggestedSkill: PedagogicalSkillId | undefined,
  context: ResolvedConversationContext,
): TurnTeachingGoal {
  const cues = detectTurnCompositionCues(question);
  if (cues.intentCue === 'practice_exercises' || context.preferPracticeCue) return 'practice';
  if (cues.intentCue === 'comparison_table' || context.allowGeneralComparison) return 'compare';
  if (cues.intentCue === 'hint_only' || suggestedSkill === 'guided_hints_v1') return 'hint';
  if (suggestedSkill === 'check_work_v1') return 'check';
  if (cues.intentCue === 'full_solution' || suggestedSkill === 'exam_rigor_v1') return 'solve';
  if (cues.intentCue === 'formula_only' || suggestedSkill === 'direct_v1') return 'answer';
  return 'explain';
}

/**
 * Pure deterministic TurnPlan resolver (v6 PR 1).
 * Unifies `routeStudentChatIntent` and `resolveStructuredConversationContext` under a single
 * authoritative server decision so sticky chips, local turns, and topic shifts never fight.
 */
export function resolveTurnPlan(input: ResolveTurnPlanInput): TurnPlan {
  const hasExplicitAttachEvent =
    input.explicitAction === 'attach' &&
    Boolean(input.explicitDocumentId || input.explicitChapterId || input.explicitDocumentName);
  const hasAnyScopeSignal = Boolean(
    input.explicitDocumentId ||
      input.explicitChapterId ||
      input.explicitDocumentName ||
      (input.workingSet && input.workingSet.scopeKind !== 'none'),
  );

  const route = routeStudentChatIntent(input.question, {
    hasExplicitScope: hasExplicitAttachEvent || hasAnyScopeSignal,
    fallbackLanguage: input.fallbackLanguage,
  });

  // v6 PR 2: Detect compound mixed intents ("Quand est mon prochain cours et explique-moi la loi d'Ohm ?")
  // before falling into a single-intent local workspace_read or pure course_tutor path!
  const mixedSplit =
    route.intent === 'workspace_read' || route.intent === 'course_tutor'
      ? detectMixedWorkspaceAndTutorPrompt(input.question)
      : null;

  const isLocalIntent =
    !mixedSplit &&
    (route.intent === 'greeting' ||
      route.intent === 'profile_self_query' ||
      route.intent === 'workspace_read' ||
      route.intent === 'workspace_action' ||
      route.intent === 'workspace_workflow');

  const contextResolution = resolveStructuredConversationContext({
    question: mixedSplit ? mixedSplit.tutorSubQuestion : input.question,
    explicitDocumentId: input.explicitDocumentId,
    explicitDocumentTitle: input.explicitDocumentTitle,
    explicitChapterId: input.explicitChapterId,
    explicitAction: input.explicitAction,
    workingSet: input.workingSet,
    isLocalProfileOrWorkspaceIntent: isLocalIntent,
  });

  if (mixedSplit) {
    const cues = detectTurnCompositionCues(mixedSplit.tutorSubQuestion);
    const goal = inferTeachingGoal(mixedSplit.tutorSubQuestion, route.suggestedSkill, contextResolution);
    const evidence: TurnEvidencePolicy =
      contextResolution.forceGeneralDetach || input.allowGeneralFallback === true
        ? 'none'
        : contextResolution.effectiveDocumentId ||
            contextResolution.effectiveChapterId ||
            (contextResolution.effectiveMultiDocumentIds?.length ?? 0) > 0
          ? 'required'
          : 'related';
    const ops: AllowedOperation[] = [
      { kind: 'workspace_read', readKind: mixedSplit.workspaceReadKind },
      ...(evidence === 'none'
        ? ([{ kind: 'tutor_generate' }] as const)
        : ([{ kind: 'course_retrieval' }, { kind: 'tutor_generate' }] as const)),
    ];
    return {
      intent: 'mixed',
      legacyRouteIntent: 'course_tutor',
      language: route.language,
      workspaceReadKind: mixedSplit.workspaceReadKind,
      workspaceQuery: mixedSplit.workspaceQuery,
      tutorSubQuestion: mixedSplit.tutorSubQuestion,
      suggestedSkill: route.suggestedSkill,
      teaching: {
        goal,
        evidence,
        reference: contextResolution.pattern === 'topic_shift' ? 'new_scope' : 'unspecified',
        depth: cues.depthOverride ?? 'auto',
      },
      operations: ops,
      contextResolution,
      plannerSource: 'deterministic',
      reason: `mixed_${mixedSplit.workspaceReadKind}_and_tutor`,
    };
  }

  if (route.intent === 'greeting') {
    return {
      intent: 'chat',
      legacyRouteIntent: 'greeting',
      language: route.language,
      operations: [{ kind: 'local_greeting' }],
      contextResolution,
      reason: route.reason,
    };
  }

  if (route.intent === 'profile_self_query') {
    return {
      intent: 'chat',
      legacyRouteIntent: 'profile_self_query',
      language: route.language,
      operations: [{ kind: 'local_profile_read' }],
      contextResolution,
      reason: route.reason,
    };
  }

  if (route.intent === 'workspace_read') {
    return {
      intent: 'workspace',
      legacyRouteIntent: 'workspace_read',
      language: route.language,
      workspaceReadKind: route.workspaceReadKind,
      operations: [{ kind: 'workspace_read', readKind: route.workspaceReadKind }],
      contextResolution,
      reason: route.reason,
    };
  }

  if (route.intent === 'workspace_workflow') {
    return {
      intent: 'workspace',
      legacyRouteIntent: 'workspace_workflow',
      language: route.language,
      workflowKind: route.workflowKind,
      operations: [{ kind: 'workspace_workflow', workflowKind: route.workflowKind }],
      contextResolution,
      reason: route.reason,
    };
  }

  if (route.intent === 'workspace_action') {
    return {
      intent: 'workspace',
      legacyRouteIntent: 'workspace_action',
      language: route.language,
      operations: [{ kind: 'workspace_proposal' }],
      contextResolution,
      reason: route.reason,
    };
  }

  // Contextual clarification when a vague follow-up immediately follows a local workspace turn
  if (contextResolution.pattern === 'ambiguous_followup_clarify') {
    const prevDomain = input.workingSet?.lastFocusDomain ?? 'calendar';
    const clarificationKind = contextResolution.clarificationKind ?? 'ambiguous_reference';
    return {
      intent: 'clarify',
      legacyRouteIntent: 'course_tutor',
      language: route.language,
      operations: [{ kind: 'clarify_reply' }],
      clarification: clarificationKind,
      clarificationReply: formatContextualClarificationReply(
        route.language,
        prevDomain,
        contextResolution.availableDocumentTitle,
      ),
      contextResolution,
      reason: 'ambiguous_followup_after_workspace_focus',
    };
  }

  const cues = detectTurnCompositionCues(input.question);
  const goal = inferTeachingGoal(input.question, route.suggestedSkill, contextResolution);
  const evidence: TurnEvidencePolicy =
    route.intent === 'passage_lookup'
      ? 'exact_extract'
      : contextResolution.forceGeneralDetach || input.allowGeneralFallback === true
        ? 'none'
        : contextResolution.effectiveDocumentId ||
            contextResolution.effectiveChapterId ||
            (contextResolution.effectiveMultiDocumentIds?.length ?? 0) > 0
          ? 'required'
          : 'related';

  const reference: TurnReferenceKind =
    contextResolution.pattern === 'explicit_attach'
      ? 'new_scope'
      : contextResolution.pattern === 'page_shift'
        ? 'named_source'
        : contextResolution.pattern === 'continuation' ||
            contextResolution.pattern === 'practice' ||
            contextResolution.pattern === 'cross_topic_comparison'
          ? 'previous_answer'
          : contextResolution.pattern === 'topic_shift'
            ? 'new_scope'
            : contextResolution.inheritedFromWorkingSet
              ? 'active_topic'
              : 'unspecified';

  return {
    intent: 'teach',
    legacyRouteIntent: route.intent,
    language: route.language,
    suggestedSkill: route.suggestedSkill,
    teaching: {
      goal,
      evidence,
      reference,
      depth: cues.depthOverride ?? 'auto',
    },
    operations:
      evidence === 'none'
        ? [{ kind: 'tutor_generate' }]
        : evidence === 'exact_extract'
          ? [{ kind: 'course_retrieval' }]
          : [{ kind: 'course_retrieval' }, { kind: 'tutor_generate' }],
    contextResolution,
    reason: contextResolution.pattern === 'topic_shift' ? 'topic_shift_auto_discovery' : route.reason,
  };
}

export interface StaleWorkingSetCheckResult {
  readonly stale: boolean;
  readonly expectedVersion?: number;
  readonly currentVersion?: number;
  readonly currentSummary?: ClientWorkingSetSummary;
}

/**
 * Checks client optimistic concurrency precondition BEFORE optional paid work when
 * the client explicitly attempts a scope mutation (`attach` / `detach`).
 */
export function checkStaleWorkingSetPrecondition(input: {
  readonly conversationId?: string;
  readonly workingSetAction?: WorkingSetAction;
  readonly expectedWorkingSetVersion?: number;
  readonly serverWorkingSet: ConversationWorkingSetSnapshot | null;
}): StaleWorkingSetCheckResult {
  if (!input.conversationId) return { stale: false };
  if (input.workingSetAction !== 'attach' && input.workingSetAction !== 'detach') {
    return { stale: false };
  }
  if (input.expectedWorkingSetVersion === undefined || !input.serverWorkingSet) {
    return { stale: false };
  }
  // If the server invalidated the working set due to an out-of-band delete/epoch trigger,
  // allow an explicit fresh attach/detach to re-establish scope rather than trapping the user.
  if (input.serverWorkingSet.invalidated) {
    return { stale: false };
  }
  if (input.expectedWorkingSetVersion !== input.serverWorkingSet.workingSetVersion) {
    return {
      stale: true,
      expectedVersion: input.expectedWorkingSetVersion,
      currentVersion: input.serverWorkingSet.workingSetVersion,
      currentSummary: toClientWorkingSetSummary(input.serverWorkingSet),
    };
  }
  return { stale: false };
}

export interface WorkingSetRpcClientLike {
  rpc: (
    fn: string,
    args?: Record<string, unknown>,
  ) => PromiseLike<{ data: unknown; error: { code?: string; message?: string } | null }>;
}

export interface CommitTurnWorkingSetParams {
  readonly client: WorkingSetRpcClientLike;
  readonly conversationId: string;
  readonly expectedVersion: number;
  readonly preserveScope: boolean;
  readonly scopeKind?: 'none' | 'document' | 'chapter' | 'multi_document';
  readonly documents?: readonly { readonly documentId: string; readonly pages: readonly number[] | null }[];
  readonly activeChapterId?: string | null;
  readonly lastTurnId?: string | null;
  readonly lastFocusDomain: ConversationFocusDomain;
  readonly pendingClarificationKind?: ClarificationKind | null;
  readonly activeTopicRef?: string | null;
  readonly fallbackSnapshot: ConversationWorkingSetSnapshot | null;
}

export interface CommitTurnWorkingSetResult {
  readonly summary: ClientWorkingSetSummary | undefined;
  readonly snapshot: ConversationWorkingSetSnapshot | null;
  readonly conflicted: boolean;
}

function isMissingRpcError(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  return (
    err.code === '42883' ||
    err.code === 'PGRST202' ||
    Boolean(err.message && /could not find the function|does not exist/i.test(err.message))
  );
}

/**
 * Unified CAS working-set & focus commit (`finalizeTurn` state persistence).
 *
 * - Calls `upsert_assistant_conversation_working_set_v2` with exact optimistic concurrency.
 * - Falls back safely to legacy 5-arg `upsert_assistant_conversation_working_set` ONLY if v2
 *   is temporarily absent during rolling deploy AND `preserveScope === false`.
 * - On `version_conflict`, NEVER merges the newer version onto the stale pre-turn snapshot!
 *   Instead reloads the authoritative current snapshot via `get_assistant_conversation_working_set`.
 */
export async function commitTurnWorkingSetAndFocus(
  params: CommitTurnWorkingSetParams,
): Promise<CommitTurnWorkingSetResult> {
  const { client, conversationId, expectedVersion, fallbackSnapshot } = params;

  const reloadFreshSnapshot = async (): Promise<CommitTurnWorkingSetResult> => {
    try {
      const { data: freshData, error: freshErr } = await client.rpc(
        'get_assistant_conversation_working_set',
        { p_conversation_id: conversationId },
      );
      if (!freshErr) {
        const parsed = parseWorkingSetRpcSnapshot(freshData, conversationId);
        if (parsed) {
          return {
            summary: toClientWorkingSetSummary(parsed),
            snapshot: parsed,
            conflicted: true,
          };
        }
      }
    } catch {
      // Fail safely without synthesizing a merged stale snapshot
    }
    return {
      summary: undefined,
      snapshot: null,
      conflicted: true,
    };
  };

  try {
    const cleanTopicRef = params.activeTopicRef
      ? params.activeTopicRef.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 120) || null
      : null;

    const v2Args: Record<string, unknown> = {
      p_conversation_id: conversationId,
      p_expected_version: expectedVersion,
      p_preserve_scope: params.preserveScope,
      p_last_focus_domain: params.lastFocusDomain,
      ...(params.lastTurnId ? { p_last_turn_id: params.lastTurnId } : {}),
      ...(params.pendingClarificationKind
        ? { p_pending_clarification_kind: params.pendingClarificationKind }
        : {}),
      ...(cleanTopicRef ? { p_active_topic_ref: cleanTopicRef } : {}),
    };
    if (!params.preserveScope) {
      v2Args.p_scope_kind = params.scopeKind ?? 'none';
      v2Args.p_documents = params.documents ?? [];
      if (params.activeChapterId) {
        v2Args.p_active_chapter_id = params.activeChapterId;
      }
    }

    let { data, error } = await client.rpc('upsert_assistant_conversation_working_set_v2', v2Args);

    // Rolling-deployment compatibility: if v2 RPC is not yet live in DB, fall back to v1 for scope writes
    if (isMissingRpcError(error)) {
      if (params.preserveScope) {
        return {
          summary: fallbackSnapshot ? toClientWorkingSetSummary(fallbackSnapshot) : undefined,
          snapshot: fallbackSnapshot,
          conflicted: false,
        };
      }
      const v1Res = await client.rpc('upsert_assistant_conversation_working_set', {
        p_conversation_id: conversationId,
        p_scope_kind: params.scopeKind ?? 'none',
        p_documents: params.documents ?? [],
        ...(params.activeChapterId ? { p_active_chapter_id: params.activeChapterId } : {}),
        p_expected_version: expectedVersion,
      });
      data = v1Res.data;
      error = v1Res.error;
    }

    if (!error && data && typeof data === 'object' && !Array.isArray(data)) {
      const parsed = parseWorkingSetRpcSnapshot(data, conversationId);
      if (parsed) {
        return {
          summary: toClientWorkingSetSummary(parsed),
          snapshot: parsed,
          conflicted: false,
        };
      }
      const rec = data as { error?: unknown };
      if (rec.error === 'version_conflict') {
        return await reloadFreshSnapshot();
      }
    }
  } catch {
    // Best-effort commit never discards an already authorized/verified answer.
  }

  return {
    summary: fallbackSnapshot ? toClientWorkingSetSummary(fallbackSnapshot) : undefined,
    snapshot: fallbackSnapshot,
    conflicted: false,
  };
}
