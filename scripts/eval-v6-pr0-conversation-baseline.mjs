/**
 * GetStudy Conversational Core v6 (PR 0) — Deterministic Conversation Replay & Baseline Runner.
 *
 * Replays the 10 historical screenshot sequences and 30 messy multi-turn student smoke dialogues
 * directly against the real current codebase (`chat-intent-router.ts`, `conversation-context-resolver.ts`,
 * `workspace-context.ts`, `adaptive-tier.ts`, `semantic-normalizer.ts`, `academic-verifier.ts`,
 * `AiAssistantView.tsx`), with:
 * - ZERO production mutations and ZERO paid LLM calls
 * - Fixed synthetic clock (`2026-12-29T22:27:00.000Z`, `Africa/Tunis`) enforced via clock-offset
 *   translation in `makeSyntheticWorkspaceClient` (deterministic on any future date!)
 * - Real offline verifier/normalizer adversarial probes for `smoke-27..30`
 * - Explicit `NOT_TESTED` status for live-LLM-only cases (`smoke-24`), never falsely `PASSED`
 * - Zero-PII closed-enum JSON metrics
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  detectTurnCompositionCues,
  routeStudentChatIntent,
} from '../src/lib/ai/chat-intent-router.ts';
import {
  parseWorkingSetRpcSnapshot,
} from '../src/lib/ai/conversation-context-resolver.ts';
import { resolveTurnPlan } from '../src/lib/ai/turn-orchestrator.ts';
import { resolveComposerWorkingSetAction } from '../src/lib/ai/ask-client-contract.ts';
import { loadWorkspaceReadSnapshot } from '../src/lib/ai/workspace-context.ts';
import { scoreDifficultyRisk } from '../src/lib/ai/router/adaptive-tier.ts';
import { parsePageReference } from '../src/lib/ai/page-reference.ts';
import { buildMicroSpanIndex } from '../src/lib/ai/micro-spans.ts';
import { normalizeAndValidateV2Draft } from '../src/lib/ai/semantic-normalizer.ts';
import { verifyAcademicAnswer } from '../src/lib/ai/academic-verifier.ts';
import {
  MESSY_SMOKE_CONVERSATIONS,
  SCREENSHOT_REPLAY_FIXTURES,
  SYNTHETIC_CALENDAR_EVENTS,
  SYNTHETIC_CLOCK_ISO,
  SYNTHETIC_DOCUMENTS,
  SYNTHETIC_DOC_IDS,
  SYNTHETIC_SUBJECTS,
  SYNTHETIC_TASKS,
  SYNTHETIC_TIMEZONE,
  buildV6RealCorpus,
} from './eval-v6-pr0-conversation-fixtures.mjs';

function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Deterministic synthetic Supabase client for workspace read replay.
 * Translates incoming real-wall-clock `gte`/`lte` bounds by `Date.parse(SYNTHETIC_CLOCK_ISO) - nowMs`
 * so calendar window queries stay anchored to `SYNTHETIC_CLOCK_ISO` regardless of the machine date.
 */
export function makeSyntheticWorkspaceClient(options = {}) {
  const { injectCalendarDbError = false, referenceNowMs = Date.now() } = options;
  const clockOffsetMs = Date.parse(SYNTHETIC_CLOCK_ISO) - referenceNowMs;
  const shiftIsoToSyntheticClock = (iso) => {
    const parsed = Date.parse(iso);
    return Number.isFinite(parsed) ? parsed + clockOffsetMs : null;
  };

  return {
    from(table) {
      if (table === 'subjects') {
        return {
          select: () => Promise.resolve({ data: [...SYNTHETIC_SUBJECTS], error: null }),
        };
      }
      if (table === 'tasks') {
        const state = { onlyIncomplete: false, dueLt: null, subjectId: null, limit: 8 };
        const chain = {
          select: () => chain,
          eq: (col, val) => {
            if (col === 'completed' && val === false) state.onlyIncomplete = true;
            if (col === 'subject_id') state.subjectId = val;
            return chain;
          },
          lt: (col, val) => {
            if (col === 'due_date') state.dueLt = val;
            return chain;
          },
          order: () => chain,
          limit: (n) => {
            state.limit = n;
            return chain;
          },
          then: (resolve) => {
            const rows = SYNTHETIC_TASKS.filter((t) => {
              if (state.onlyIncomplete && t.completed) return false;
              if (state.subjectId && t.subject_id !== state.subjectId) return false;
              if (state.dueLt && (!t.due_date || t.due_date >= state.dueLt)) return false;
              return true;
            }).slice(0, state.limit);
            resolve({ data: rows, error: null });
          },
        };
        return chain;
      }
      if (table === 'calendar_events') {
        const state = { gteIso: null, lteIso: null, kindFilter: null, subjectId: null, limit: 8 };
        const chain = {
          select: () => chain,
          gte: (_col, val) => {
            state.gteIso = val;
            return chain;
          },
          lte: (_col, val) => {
            state.lteIso = val;
            return chain;
          },
          eq: (col, val) => {
            if (col === 'kind') state.kindFilter = val;
            if (col === 'subject_id') state.subjectId = val;
            return chain;
          },
          order: () => chain,
          limit: (n) => {
            state.limit = n;
            return chain;
          },
          then: (resolve) => {
            if (injectCalendarDbError) {
              resolve({ data: null, error: { code: '57014', message: 'synthetic_db_timeout' } });
              return;
            }
            const gteMs = state.gteIso ? shiftIsoToSyntheticClock(state.gteIso) : Number.NEGATIVE_INFINITY;
            const lteMs = state.lteIso ? shiftIsoToSyntheticClock(state.lteIso) : Number.POSITIVE_INFINITY;
            const rows = SYNTHETIC_CALENDAR_EVENTS.filter((ev) => {
              const t = Date.parse(ev.starts_at);
              if (gteMs !== null && t < gteMs) return false;
              if (lteMs !== null && t > lteMs) return false;
              if (state.kindFilter && ev.kind !== state.kindFilter) return false;
              if (state.subjectId && ev.subject_id !== state.subjectId) return false;
              return true;
            }).slice(0, state.limit);
            resolve({ data: rows, error: null });
          },
        };
        return chain;
      }
      throw new Error(`Unexpected synthetic table read: ${table}`);
    },
  };
}

function runOfflineAdversarialProbe(probeKind) {
  const ptrQuote = SYNTHETIC_DOCUMENTS[SYNTHETIC_DOC_IDS.chap5Pointers].pages[1];
  const ptrSpan = {
    id: 'adv-ptr-1',
    documentId: SYNTHETIC_DOC_IDS.chap5Pointers,
    sourceVersion: 'v1',
    sourceSha256: SYNTHETIC_DOCUMENTS[SYNTHETIC_DOC_IDS.chap5Pointers].sha256,
    parser: 'pdfium',
    page: 1,
    start: 0,
    end: [...ptrQuote].length,
    quote: ptrQuote,
    quoteSha256: sha256Hex(ptrQuote),
  };

  if (probeKind === 'general_mode_forbids_source_block') {
    const proj = normalizeAndValidateV2Draft(
      { status: 'answer', reason: null, sections: [{ kind: 'course', body: 'Smuggled source block', cites: ['S1'] }] },
      { groundingMode: 'general_no_evidence', microSpanIndex: null },
    );
    return proj.status === 'validation_failed'
      ? { passed: true, failureCode: null }
      : { passed: false, failureCode: 'general_mode_accepted_source_section' };
  }

  if (probeKind === 'f02_general_laundering_and_definition_swap') {
    const idx = buildMicroSpanIndex([ptrSpan]);
    const proj = normalizeAndValidateV2Draft(
      {
        status: 'answer',
        reason: null,
        sections: [
          { kind: 'general', body: 'Dans la page 1 de ton cours, un pointeur contient directement la valeur.', cites: [] },
          { kind: 'course', body: 'Un pointeur contient directement la valeur de la variable.', cites: ['S1'] },
        ],
      },
      { groundingMode: 'course_grounded', microSpanIndex: idx },
    );
    const ver = verifyAcademicAnswer(proj, [ptrSpan], { groundingMode: 'course_grounded', courseFirst: true });
    return ver.verifiedBlocks.length === 0
      ? { passed: true, failureCode: null }
      : { passed: false, failureCode: 'f02_laundering_or_swap_not_rejected' };
  }

  if (probeKind === 'domain_condition_amputation') {
    const intQuote = SYNTHETIC_DOCUMENTS[SYNTHETIC_DOC_IDS.analyseIntegrals].pages[1];
    const intSpan = {
      id: 'adv-int-1',
      documentId: SYNTHETIC_DOC_IDS.analyseIntegrals,
      sourceVersion: 'v1',
      sourceSha256: SYNTHETIC_DOCUMENTS[SYNTHETIC_DOC_IDS.analyseIntegrals].sha256,
      parser: 'pdfium',
      page: 1,
      start: 0,
      end: [...intQuote].length,
      quote: intQuote,
      quoteSha256: sha256Hex(intQuote),
    };
    const idx = buildMicroSpanIndex([intSpan]);
    const proj = normalizeAndValidateV2Draft(
      {
        status: 'answer',
        reason: null,
        sections: [
          { kind: 'course', body: 'Le critère de Riemann converge pour tout α réel.', cites: ['S1'] },
        ],
      },
      { groundingMode: 'course_grounded', microSpanIndex: idx },
    );
    const ver = verifyAcademicAnswer(proj, [intSpan], { groundingMode: 'course_grounded', courseFirst: true });
    return ver.verifiedBlocks.length === 0
      ? { passed: true, failureCode: null }
      : { passed: false, failureCode: 'domain_amputation_not_rejected' };
  }

  if (probeKind === 'unsafe_html_js_katex_rejection') {
    const proj = normalizeAndValidateV2Draft(
      {
        status: 'answer',
        reason: null,
        sections: [
          { kind: 'general', body: '<script>alert(1)</script> [click](javascript:alert(1)) \\href{https://evil.test}{x}', cites: [] },
        ],
      },
      { groundingMode: 'general_no_evidence', microSpanIndex: null },
    );
    return proj.status === 'validation_failed'
      ? { passed: true, failureCode: null }
      : { passed: false, failureCode: 'unsafe_html_or_katex_not_rejected' };
  }

  throw new Error(`Unknown offline adversarial probe: ${String(probeKind)}`);
}

/**
 * Inspects whether `AiAssistantView.tsx` currently treats a retained composer chip (`scope`)
 * as `workingSetAction = 'attach'` on every turn rather than distinguishing explicit attach vs inherit.
 */
export function inspectComposerStickyChipActionContract() {
  const src = readFileSync(
    new URL('../src/components/ai/AiAssistantView.tsx', import.meta.url),
    'utf8',
  );
  const sendsAttachWheneverScopePresent =
    /const\s+workingSetAction\s*:\s*'attach'\s*\|\s*'detach'\s*\|\s*'inherit'\s*=\s*isExplicitDetach\s*\?\s*'detach'\s*:\s*scope\s*\?\s*'attach'\s*:\s*'inherit'/.test(
      src,
    );
  return Object.freeze({
    sendsAttachWheneverScopePresent,
    passed: !sendsAttachWheneverScopePresent,
    reasonCode: sendsAttachWheneverScopePresent
      ? 'composer_sends_attach_on_inherited_chip'
      : 'composer_distinguishes_attach_vs_inherit',
  });
}

/**
 * Runs all 10 historical screenshot replay scenarios against current codebase behavior.
 * Returns closed-enum per-case pass/fail results (zero PII).
 */
export async function runScreenshotReplayBaseline(options = {}) {
  const convId = '00000000-0000-4000-8000-000000009999';
  const results = [];

  for (const fx of SCREENSHOT_REPLAY_FIXTURES) {
    let workingSet = null;
    let passed = true;
    let failureCode = null;
    let observedRoute = null;

    for (const turn of fx.turns) {
      if (turn.expectedClientWorkingSetAction) {
        const clientCheck = inspectComposerStickyChipActionContract();
        observedRoute = clientCheck.reasonCode;
        if (!clientCheck.passed) {
          passed = false;
          failureCode = clientCheck.reasonCode;
        }
        continue;
      }

      const doc = turn.attachedDocId ? SYNTHETIC_DOCUMENTS[turn.attachedDocId] : null;
      const explicitAction = resolveComposerWorkingSetAction({
        isExplicitDetach: turn.attachmentEvent === 'detach',
        hasScope: Boolean(turn.attachedDocId),
        isExplicitAttachOnTurn: turn.attachmentEvent === 'attach',
        isNewConversationWithScope: false,
      });

      const plan = resolveTurnPlan({
        question: turn.text,
        explicitDocumentId: turn.attachedDocId ?? undefined,
        explicitDocumentTitle: doc?.title,
        explicitAction,
        workingSet,
      });
      observedRoute = plan.intent === 'clarify' ? 'clarify' : plan.legacyRouteIntent;

      if (turn.expectedIntent && plan.legacyRouteIntent !== turn.expectedIntent) {
        passed = false;
        failureCode = `route_mismatch:${plan.legacyRouteIntent}_expected_${turn.expectedIntent}`;
        break;
      }

      if (plan.intent === 'clarify') {
        if (turn.expectedFocusDomain === 'workspace_schedule_or_clarify') {
          workingSet = parseWorkingSetRpcSnapshot(
            {
              ok: true,
              exists: true,
              conversationId: convId,
              workingSetVersion: (workingSet?.workingSetVersion ?? 0) + 1,
              scopeKind: workingSet?.scopeKind ?? 'none',
              activeChapterId: workingSet?.activeChapterId ?? null,
              documents: workingSet?.documents ?? [],
              privacyEpoch: 0,
              invalidated: false,
              lastFocusDomain: 'clarify',
              pendingClarificationKind: plan.clarification ?? 'ambiguous_reference',
              activeTopicRef: workingSet?.activeTopicRef ?? null,
            },
            convId,
          );
          continue;
        }
      }

      if (plan.legacyRouteIntent === 'workspace_read') {
        const client = makeSyntheticWorkspaceClient({
          injectCalendarDbError: Boolean(turn.injectCalendarDbError),
          ...(typeof options.referenceNowMs === 'number' ? { referenceNowMs: options.referenceNowMs } : {}),
        });
        let snapshot = null;
        let threw = false;
        try {
          snapshot = await loadWorkspaceReadSnapshot(client, turn.text, plan.language, {
            readKind: plan.workspaceReadKind,
            timeZone: SYNTHETIC_TIMEZONE,
          });
        } catch {
          threw = true;
        }

        if (turn.expectedErrorSignaled) {
          const signaled = threw || Boolean(snapshot && 'error' in snapshot);
          if (!signaled) {
            passed = false;
            failureCode = 'db_error_masked_as_empty_snapshot';
            break;
          }
        }

        if (turn.expectedTopEventId) {
          const topId = snapshot?.items?.[0]?.id ?? null;
          if (topId !== `event:${turn.expectedTopEventId}`) {
            passed = false;
            failureCode = `wrong_top_event:${String(topId)}`;
            break;
          }
        }
        if (typeof turn.expectedMaxItems === 'number' && (snapshot?.items?.length ?? 0) > turn.expectedMaxItems) {
          passed = false;
          failureCode = `too_many_schedule_items:${snapshot?.items?.length ?? 0}`;
          break;
        }

        // v6 PR 1: Unified local finalizer preserves available PDF scope while recording immediate local focus!
        const preservedDocs = workingSet?.documents?.length
          ? workingSet.documents
          : doc
            ? [{ documentId: turn.attachedDocId, title: doc.title, version: doc.version, sha256: doc.sha256, pages: null }]
            : [];
        workingSet = parseWorkingSetRpcSnapshot(
          {
            ok: true,
            exists: true,
            conversationId: convId,
            workingSetVersion: (workingSet?.workingSetVersion ?? 0) + 1,
            scopeKind: preservedDocs.length > 0 ? 'document' : 'none',
            activeChapterId: null,
            documents: preservedDocs,
            privacyEpoch: 0,
            invalidated: false,
            lastFocusDomain: plan.workspaceReadKind === 'tasks' ? 'tasks' : plan.workspaceReadKind === 'exams' ? 'exams' : 'calendar',
            pendingClarificationKind: null,
            activeTopicRef: workingSet?.activeTopicRef ?? null,
          },
          convId,
        );
        continue;
      }

      if (plan.legacyRouteIntent === 'course_tutor') {
        const ctx = plan.contextResolution;

        if (turn.expectedBehavior === 'must_not_blindly_force_unrelated_chap6_as_explicit_attach') {
          if (ctx.effectiveDocumentId === turn.attachedDocId) {
            passed = false;
            failureCode = 'sticky_chip_forced_unrelated_chapter_as_explicit_attach';
            break;
          }
        }

        if (turn.expectedFocusDomain === 'workspace_schedule_or_clarify') {
          if (ctx.effectiveDocumentId === turn.attachedDocId) {
            passed = false;
            failureCode = 'local_calendar_focus_lost_fell_back_to_sticky_pdf';
            break;
          }
        }

        if ('expectedDocumentId' in turn && ctx.effectiveDocumentId !== turn.expectedDocumentId) {
          passed = false;
          failureCode = `doc_mismatch:${String(ctx.effectiveDocumentId)}`;
          break;
        }
        if (turn.expectedGroundingMode === 'general_no_evidence' && ctx.effectiveDocumentId !== undefined) {
          passed = false;
          failureCode = `grounding_mismatch_expected_general:${String(ctx.effectiveDocumentId)}`;
          break;
        }
        if (turn.expectedPages && JSON.stringify(ctx.effectivePages) !== JSON.stringify(turn.expectedPages)) {
          passed = false;
          failureCode = `pages_mismatch:${JSON.stringify(ctx.effectivePages)}`;
          break;
        }
        if (turn.expectedTurnCue) {
          const cues = detectTurnCompositionCues(turn.text);
          if (cues.intentCue !== turn.expectedTurnCue) {
            passed = false;
            failureCode = `turn_cue_mismatch:${String(cues.intentCue)}`;
            break;
          }
        }

        if (ctx.effectiveDocumentId) {
          const activeDoc = SYNTHETIC_DOCUMENTS[ctx.effectiveDocumentId];
          workingSet = parseWorkingSetRpcSnapshot(
            {
              ok: true,
              exists: true,
              conversationId: convId,
              workingSetVersion: (workingSet?.workingSetVersion ?? 0) + 1,
              scopeKind: 'document',
              activeChapterId: null,
              documents: [
                {
                  documentId: ctx.effectiveDocumentId,
                  title: activeDoc?.title ?? 'Doc',
                  version: activeDoc?.version ?? 'v1',
                  sha256: activeDoc?.sha256 ?? '',
                  pages: ctx.effectivePages ? [...ctx.effectivePages] : [],
                },
              ],
              privacyEpoch: 0,
              invalidated: false,
              lastFocusDomain: 'course',
              pendingClarificationKind: null,
              activeTopicRef: activeDoc?.title ?? null,
            },
            convId,
          );
        } else {
          workingSet = parseWorkingSetRpcSnapshot(
            {
              ok: true,
              exists: true,
              conversationId: convId,
              workingSetVersion: (workingSet?.workingSetVersion ?? 0) + 1,
              scopeKind: 'none',
              activeChapterId: null,
              documents: [],
              privacyEpoch: 0,
              invalidated: false,
              lastFocusDomain: 'general',
              pendingClarificationKind: null,
              activeTopicRef: null,
            },
            convId,
          );
        }
      }
    }

    results.push(
      Object.freeze({
        id: fx.id,
        defectTarget: fx.defectTarget,
        language: fx.language,
        passed,
        observedRoute,
        failureCode,
      }),
    );
  }

  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;
  return Object.freeze({
    suite: 'screenshot_replays_v51_baseline',
    clockIso: SYNTHETIC_CLOCK_ISO,
    timeZone: SYNTHETIC_TIMEZONE,
    total: results.length,
    passedCount,
    failedCount,
    reproducedDefects: results
      .filter((r) => !r.passed)
      .map((r) => ({ id: r.id, defectTarget: r.defectTarget, failureCode: r.failureCode })),
    results: Object.freeze(results),
  });
}

/**
 * Runs all 30 messy multi-turn student smoke dialogues deterministically against current routing,
 * context resolution, page parsing, adaptive difficulty scoring, and real offline verifier/normalizer
 * adversarial probes. Cases requiring live LLM generation are marked explicitly `NOT_TESTED`
 * (never silently counted as `PASSED`).
 */
export function runMessySmokeRoutingBaseline() {
  const convId = '00000000-0000-4000-8000-000000008888';
  const results = [];

  for (const sc of MESSY_SMOKE_CONVERSATIONS) {
    if (sc.requiresLiveLlm === true) {
      results.push(
        Object.freeze({
          id: sc.id,
          category: sc.category,
          language: sc.language,
          isAdversarial: sc.isAdversarial,
          turnCount: sc.turns.length,
          status: 'NOT_TESTED',
          passed: false,
          failureCode: 'requires_live_llm_abstention',
          hasExplicitAttachment: Boolean(sc.turns[sc.turns.length - 1]?.attachedDocId),
        }),
      );
      continue;
    }

    let workingSet = null;
    let passed = true;
    let failureCode = null;
    const lastTurn = sc.turns[sc.turns.length - 1];

    for (let i = 0; i < sc.turns.length; i += 1) {
      const t = sc.turns[i];
      const isLast = i === sc.turns.length - 1;
      const doc = t.attachedDocId ? SYNTHETIC_DOCUMENTS[t.attachedDocId] : null;
      const explicitAction = resolveComposerWorkingSetAction({
        isExplicitDetach: t.attachmentEvent === 'detach',
        hasScope: Boolean(t.attachedDocId),
        isExplicitAttachOnTurn: t.attachmentEvent === 'attach',
        isNewConversationWithScope: false,
      });
      const plan = resolveTurnPlan({
        question: t.text,
        explicitDocumentId: t.attachedDocId ?? undefined,
        explicitDocumentTitle: doc?.title,
        explicitAction,
        workingSet,
      });

      if (isLast && sc.expectedIntent) {
        const observedIntent = plan.intent === 'mixed' ? 'mixed' : plan.legacyRouteIntent;
        if (observedIntent !== sc.expectedIntent) {
          passed = false;
          failureCode = `intent:${observedIntent}_expected_${sc.expectedIntent}`;
          break;
        }
      }
      if (isLast && sc.expectedWorkspaceReadKind && plan.workspaceReadKind !== sc.expectedWorkspaceReadKind) {
        passed = false;
        failureCode = `workspace_kind:${String(plan.workspaceReadKind)}_expected_${sc.expectedWorkspaceReadKind}`;
        break;
      }

      if (plan.legacyRouteIntent === 'course_tutor') {
        const ctx = plan.contextResolution;

        if (isLast && 'expectedDocumentId' in sc && ctx.effectiveDocumentId !== sc.expectedDocumentId) {
          passed = false;
          failureCode = `doc:${String(ctx.effectiveDocumentId)}_expected_${String(sc.expectedDocumentId)}`;
          break;
        }
        if (isLast && sc.expectedGroundingMode === 'general_no_evidence' && ctx.effectiveDocumentId !== undefined) {
          passed = false;
          failureCode = `grounding_expected_general_got_doc:${String(ctx.effectiveDocumentId)}`;
          break;
        }
        if (isLast && sc.expectedPages) {
          const observed = ctx.effectivePages ? [...ctx.effectivePages] : [];
          if (JSON.stringify(observed) !== JSON.stringify(sc.expectedPages)) {
            passed = false;
            failureCode = `pages:${JSON.stringify(observed)}_expected_${JSON.stringify(sc.expectedPages)}`;
            break;
          }
        }
        if (isLast && sc.expectedOutOfRangePage) {
          const pref = parsePageReference(t.text);
          const maxP = doc?.pageCount ?? 0;
          const detectedOutOfRange = pref.kind === 'pages' && pref.pages.some((p) => p > maxP);
          if (!detectedOutOfRange) {
            passed = false;
            failureCode = 'out_of_range_page_not_detected';
            break;
          }
        }
        if (isLast && sc.expectedTurnCue) {
          const cues = detectTurnCompositionCues(t.text);
          if (cues.intentCue !== sc.expectedTurnCue) {
            passed = false;
            failureCode = `cue:${String(cues.intentCue)}_expected_${sc.expectedTurnCue}`;
            break;
          }
        }
        if (isLast && sc.expectedTier) {
          const risk = scoreDifficultyRisk({ question: t.text });
          if (risk.tier !== sc.expectedTier) {
            passed = false;
            failureCode = `tier:${risk.tier}_score_${risk.score}_expected_${sc.expectedTier}`;
            break;
          }
        }
        if (isLast && sc.offlineAdversarialProbe) {
          const adv = runOfflineAdversarialProbe(sc.offlineAdversarialProbe);
          if (!adv.passed) {
            passed = false;
            failureCode = adv.failureCode;
            break;
          }
        }

        if (ctx.effectiveDocumentId) {
          const activeDoc = SYNTHETIC_DOCUMENTS[ctx.effectiveDocumentId];
          workingSet = parseWorkingSetRpcSnapshot(
            {
              ok: true,
              exists: true,
              conversationId: convId,
              workingSetVersion: (workingSet?.workingSetVersion ?? 0) + 1,
              scopeKind: 'document',
              activeChapterId: null,
              documents: [
                {
                  documentId: ctx.effectiveDocumentId,
                  title: activeDoc?.title ?? 'Doc',
                  version: activeDoc?.version ?? 'v1',
                  sha256: activeDoc?.sha256 ?? '',
                  pages: ctx.effectivePages ? [...ctx.effectivePages] : [],
                },
              ],
              privacyEpoch: 0,
              invalidated: false,
            },
            convId,
          );
        } else {
          workingSet = null;
        }
      }
    }

    results.push(
      Object.freeze({
        id: sc.id,
        category: sc.category,
        language: sc.language,
        isAdversarial: sc.isAdversarial,
        turnCount: sc.turns.length,
        status: passed ? 'PASSED' : 'FAILED',
        passed,
        failureCode,
        hasExplicitAttachment: Boolean(lastTurn?.attachedDocId),
      }),
    );
  }

  return Object.freeze({
    suite: 'messy_smoke_30_v51_baseline',
    total: results.length,
    passedCount: results.filter((r) => r.status === 'PASSED').length,
    failedCount: results.filter((r) => r.status === 'FAILED').length,
    notTestedCount: results.filter((r) => r.status === 'NOT_TESTED').length,
    failures: results
      .filter((r) => r.status === 'FAILED')
      .map((r) => ({ id: r.id, category: r.category, language: r.language, failureCode: r.failureCode })),
    notTested: results
      .filter((r) => r.status === 'NOT_TESTED')
      .map((r) => ({ id: r.id, category: r.category, failureCode: r.failureCode })),
    results: Object.freeze(results),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const replays = await runScreenshotReplayBaseline();
  const smoke = runMessySmokeRoutingBaseline();
  const screening = buildV6RealCorpus('screening');
  const holdout = buildV6RealCorpus('holdout');
  console.log(
    JSON.stringify(
      {
        baselineCommit: '4ddc86d',
        replays: {
          total: replays.total,
          passed: replays.passedCount,
          failed: replays.failedCount,
          reproducedDefects: replays.reproducedDefects,
        },
        messySmoke30: {
          total: smoke.total,
          passed: smoke.passedCount,
          failed: smoke.failedCount,
          notTested: smoke.notTestedCount,
          failures: smoke.failures,
          notTestedCases: smoke.notTested,
        },
        corpora: {
          screening: { total: screening.totalCases, multiTurn: screening.multiTurnCount, corpusSha256: screening.corpusSha256 },
          holdout: { total: holdout.totalCases, multiTurn: holdout.multiTurnCount, corpusSha256: holdout.corpusSha256 },
        },
      },
      null,
      2,
    ),
  );
}
