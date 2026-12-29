'use client';

import { useEffect, useState, useCallback, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { CheckCircle2, ChevronDown, Edit3, Eye, RotateCcw, X } from 'lucide-react';
import { canRolePerform } from '@/lib/ai/studio';
import { ModelProviderBadge } from './ModelProviderIcon';
import { AiStudioConfirmModal } from './AiStudioConfirmModal';
import type { AdminLayoutVariant } from './AdminMetricStrip';
import {
  normalizeStudioConfig,
  type CanaryAllowlistEntry,
  type ReleasePostureSummary,
  type StudioEndpointItem,
  type StudioRevisionItem,
} from './aiStudioTypes';

export type GovernanceRevisionSummary = StudioRevisionItem;

interface EvaluationRunItem {
  readonly evaluationRunId: string;
  readonly draftRevision: number;
  readonly reviewBinding: string;
  readonly baseGeneration: number;
  readonly corpusId: string;
  readonly corpusDigest: string;
  readonly scorerVersion: string;
  readonly metrics: Record<string, number>;
  readonly reportDigest: string;
  readonly passed: boolean;
  readonly reason: string;
  readonly recordedRole: string;
  readonly createdAt: string;
}

interface ReleaseApprovalItem {
  readonly approvalId: string;
  readonly draftRevision: number;
  readonly reviewBinding: string;
  readonly baseGeneration: number;
  readonly evaluationRunId: string | null;
  readonly decision: 'approved' | 'rejected';
  readonly rationale: string;
  readonly approverRole: string;
  readonly createdAt: string;
}

interface GovernanceSnapshot {
  readonly revisionId: string;
  readonly environment: string;
  readonly versionNumber: number;
  readonly draftRevision: number;
  readonly status: string;
  readonly activeGeneration: number;
  readonly liveReviewBinding: string;
  readonly evaluatedBinding: string | null;
  readonly evaluatedGeneration: number | null;
  readonly passingReportSha256: string | null;
  readonly reviewCurrent: boolean;
  readonly evaluationRuns: readonly EvaluationRunItem[];
  readonly releaseApprovals: readonly ReleaseApprovalItem[];
}

interface Props {
  readonly variant?: AdminLayoutVariant;
  readonly actorRole: string;
  readonly environment: string;
  readonly activeGeneration: number;
  readonly revisions: readonly StudioRevisionItem[];
  readonly endpoints: readonly StudioEndpointItem[];
  readonly releasePosture?: ReleasePostureSummary | null;
  readonly canaryAllowlist?: readonly CanaryAllowlistEntry[] | null;
  readonly initialSelectedRevisionId?: string;
  readonly onEditRevision?: (revisionId: string) => void;
}

type PendingReleaseAction =
  | { readonly kind: 'publish'; readonly rev: StudioRevisionItem }
  | { readonly kind: 'rollback'; readonly rev: StudioRevisionItem };

function getRevisionStatusBadge(status: string): string {
  switch (status) {
    case 'published':
    case 'active':
      return 'bg-emerald-500/12 border-emerald-500/35 text-emerald-300';
    case 'validated':
      return 'bg-white/[0.08] border-white/[0.20] text-white';
    case 'superseded':
      return 'bg-[#000000] border-white/[0.12] text-zinc-400';
    default:
      return 'bg-[#000000] border-white/[0.14] text-zinc-200';
  }
}

export function AiStudioGovernanceClient({
  variant = 'editorial',
  actorRole,
  environment,
  activeGeneration,
  revisions,
  endpoints,
  releasePosture = null,
  canaryAllowlist = null,
  initialSelectedRevisionId,
  onEditRevision,
}: Props) {
  const router = useRouter();
  const canEdit = canRolePerform(actorRole, 'ai.config.edit');
  const canPublish = canRolePerform(actorRole, 'ai.config.publish');
  const canRecordEval = canRolePerform(actorRole, 'ai.eval.record');
  const canApproveRelease = canRolePerform(actorRole, 'ai.release.approve');
  const canEmergencyDisable = canRolePerform(actorRole, 'ai.emergency.disable');
  const isOwner = actorRole === 'owner';

  // Release Posture & Canary Governance state (F07 / F14)
  const [targetPosture, setTargetPosture] = useState<'NO_GO' | 'CANARY' | 'GO'>(
    releasePosture?.posture ?? 'CANARY',
  );
  const [postureReason, setPostureReason] = useState('');
  const [postureStepUp, setPostureStepUp] = useState(false);
  const [postureEvalRunId, setPostureEvalRunId] = useState(releasePosture?.goEvaluationRunId ?? '');
  const [postureCommercialAttested, setPostureCommercialAttested] = useState(
    releasePosture?.goCommercialHostingAttested === true,
  );
  const [postureKillDrillAttested, setPostureKillDrillAttested] = useState(
    releasePosture?.goKillSwitchDrillAttested === true,
  );
  const [canaryUserId, setCanaryUserId] = useState('');
  const [canaryReason, setCanaryReason] = useState('');
  const [canaryExpiresAt, setCanaryExpiresAt] = useState('');
  const [canaryStepUp, setCanaryStepUp] = useState(false);

  const [inspectedRevisionId, setInspectedRevisionId] = useState<string | null>(
    () => initialSelectedRevisionId ?? null,
  );
  const [selectedRowId, setSelectedRowId] = useState<string | null>(
    () => revisions[0]?.revisionId ?? null,
  );
  const [snapshot, setSnapshot] = useState<GovernanceSnapshot | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);
  const [modalFeedback, setModalFeedback] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingReleaseAction | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [showManualEvalForm, setShowManualEvalForm] = useState(false);

  // Manual eval & approval state (for Evaluator role inside Release Inspector modal)
  const [corpusId, setCorpusId] = useState('fr-dev-30');
  const [corpusDigest, setCorpusDigest] = useState('');
  const [scorerVersion, setScorerVersion] = useState('strict-pages-v2');
  const [reportDigest, setReportDigest] = useState('');
  const [totalCases, setTotalCases] = useState('30');
  const [passedCases, setPassedCases] = useState('30');
  const [wrongTopPages, setWrongTopPages] = useState('0');
  const [extraPages, setExtraPages] = useState('0');
  const [falseRefusals, setFalseRefusals] = useState('0');
  const [evalPassed, setEvalPassed] = useState(true);
  const [evalReason, setEvalReason] = useState('');
  const [evalStepUp, setEvalStepUp] = useState(false);

  const [approvalEvalId, setApprovalEvalId] = useState('');
  const [approvalDecision, setApprovalDecision] = useState<'approved' | 'rejected'>('approved');
  const [approvalRationale, setApprovalRationale] = useState('');
  const [approvalStepUp, setApprovalStepUp] = useState(false);

  const endpointMap = useMemo(() => {
    const map = new Map<string, StudioEndpointItem>();
    for (const ep of endpoints) map.set(ep.endpointId, ep);
    return map;
  }, [endpoints]);

  const loadGovernance = useCallback(async (revisionId: string, preserveFeedback = false) => {
    setBusy('load');
    // M1: immediately clear stale snapshot before fetching the new revision
    setSnapshot(null);
    if (!preserveFeedback) setModalFeedback(null);
    try {
      const res = await fetch(`/api/admin/ai/revisions/${encodeURIComponent(revisionId)}/governance`, {
        method: 'GET',
        cache: 'no-store',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || typeof data.error === 'string') {
        setModalFeedback({ kind: 'error', message: `Governance load failed: ${data?.error ?? res.status}` });
        return;
      }
      setSnapshot(data as GovernanceSnapshot);
      const firstPassing = (data.evaluationRuns as EvaluationRunItem[] | undefined)?.find(
        run => run.passed && run.reviewBinding === data.liveReviewBinding,
      );
      setApprovalEvalId(firstPassing?.evaluationRunId ?? '');
    } catch {
      setModalFeedback({ kind: 'error', message: 'Network error loading release governance.' });
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => {
    if (!initialSelectedRevisionId) return;
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      setInspectedRevisionId(initialSelectedRevisionId);
      void loadGovernance(initialSelectedRevisionId);
    });
    return () => {
      active = false;
    };
  }, [initialSelectedRevisionId, loadGovernance]);

  useEffect(() => {
    if (!inspectedRevisionId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && busy === null) {
        e.preventDefault();
        e.stopImmediatePropagation();
        setInspectedRevisionId(null);
        setSnapshot(null);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [inspectedRevisionId, busy]);

  function openInspector(revisionId: string) {
    setInspectedRevisionId(revisionId);
    setShowManualEvalForm(false);
    void loadGovernance(revisionId);
  }

  async function handleValidate(rev: StudioRevisionItem) {
    setBusy(`validate:${rev.revisionId}`);
    setFeedback(null);
    try {
      const res = await fetch(`/api/admin/ai/drafts/${rev.revisionId}/validate`, {
        method: 'POST',
        credentials: 'same-origin',
      });
      const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || payload.valid === false) {
        const detail = Array.isArray(payload.errors) ? `: ${payload.errors.join('; ')}` : '';
        setFeedback({ kind: 'error', message: `Validation failed${detail}` });
        router.refresh();
        return;
      }
      setFeedback({ kind: 'ok', message: `Draft v${rev.versionNumber} validated.` });
      router.refresh();
    } catch {
      setFeedback({ kind: 'error', message: 'Network error validating draft.' });
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmReleaseAction(payload: { readonly reason: string; readonly stepUpConfirmed: boolean }) {
    if (!pendingAction) return;
    const rev = pendingAction.rev;
    setBusy(`${pendingAction.kind}:${rev.revisionId}`);
    setConfirmError(null);
    try {
      const path =
        pendingAction.kind === 'publish'
          ? `/api/admin/ai/revisions/${rev.revisionId}/publish`
          : '/api/admin/ai/rollback';
      const body =
        pendingAction.kind === 'publish'
          ? {
              expectedGeneration: activeGeneration,
              stepUpConfirmed: payload.stepUpConfirmed,
              reason: payload.reason,
              reviewBinding: rev.evaluatedBinding,
            }
          : {
              environment,
              targetRevisionId: rev.revisionId,
              expectedGeneration: activeGeneration,
              stepUpConfirmed: payload.stepUpConfirmed,
              reason: payload.reason,
            };
      const res = await fetch(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const err = typeof data.error === 'string' ? data.error : `http_${res.status}`;
        setConfirmError(`Action rejected (${err})`);
        return;
      }
      setFeedback({
        kind: 'ok',
        message:
          pendingAction.kind === 'publish'
            ? `Published v${rev.versionNumber} live.`
            : `Rolled back to v${rev.versionNumber}.`,
      });
      setPendingAction(null);
      router.refresh();
    } catch {
      setConfirmError('Network error communicating with AI Studio API.');
    } finally {
      setBusy(null);
    }
  }

  async function handleRecordEvaluation(event: React.FormEvent) {
    event.preventDefault();
    if (!snapshot) return;
    setBusy('eval');
    setModalFeedback(null);
    try {
      const res = await fetch(
        `/api/admin/ai/revisions/${encodeURIComponent(snapshot.revisionId)}/evaluations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({
            expectedGeneration: snapshot.activeGeneration,
            expectedBinding: snapshot.liveReviewBinding,
            corpusId: corpusId.trim(),
            corpusDigest: corpusDigest.trim().toLowerCase(),
            scorerVersion: scorerVersion.trim(),
            metrics: {
              totalCases: Number(totalCases),
              passedCases: Number(passedCases),
              wrongTopPages: Number(wrongTopPages),
              extraPages: Number(extraPages),
              falseRefusals: Number(falseRefusals),
            },
            reportDigest: reportDigest.trim().toLowerCase(),
            passed: evalPassed,
            stepUpConfirmed: evalStepUp,
            reason: evalReason.trim(),
          }),
        },
      );
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const detail = Array.isArray(data?.errors) ? ` (${data.errors.join('; ')})` : '';
        setModalFeedback({ kind: 'error', message: `Evaluation rejected: ${data?.error ?? res.status}${detail}` });
        return;
      }
      setModalFeedback({
        kind: 'ok',
        message: `Recorded evaluation ${data.evaluationRunId} (${data.passed ? 'PASS' : 'FAIL'}).`,
      });
      setEvalReason('');
      await loadGovernance(snapshot.revisionId, true);
      router.refresh();
    } catch {
      setModalFeedback({ kind: 'error', message: 'Network error recording evaluation run.' });
    } finally {
      setBusy(null);
    }
  }

  async function handleSubmitApproval(event: React.FormEvent) {
    event.preventDefault();
    if (!snapshot) return;
    setBusy('approve');
    setModalFeedback(null);
    try {
      const res = await fetch(
        `/api/admin/ai/revisions/${encodeURIComponent(snapshot.revisionId)}/approvals`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({
            expectedGeneration: snapshot.activeGeneration,
            expectedBinding: snapshot.liveReviewBinding,
            evaluationRunId: approvalEvalId.trim() || null,
            decision: approvalDecision,
            stepUpConfirmed: approvalStepUp,
            rationale: approvalRationale.trim(),
          }),
        },
      );
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setModalFeedback({ kind: 'error', message: `Approval decision rejected: ${data?.error ?? res.status}` });
        return;
      }
      setModalFeedback({
        kind: 'ok',
        message: `Recorded independent ${data.decision} decision (${data.approvalId}).`,
      });
      setApprovalRationale('');
      await loadGovernance(snapshot.revisionId, true);
      router.refresh();
    } catch {
      setModalFeedback({ kind: 'error', message: 'Network error submitting release decision.' });
    } finally {
      setBusy(null);
    }
  }

  async function handleUpdatePosture(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = postureReason.trim();
    if (!trimmed) {
      setFeedback({ kind: 'error', message: 'Enter an audit reason before changing release posture.' });
      return;
    }
    setBusy('posture');
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/ai/governance/posture', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          environment,
          posture: targetPosture,
          stepUpConfirmed: targetPosture === 'NO_GO' ? false : postureStepUp,
          reason: trimmed,
          ...(targetPosture === 'GO'
            ? {
                evaluationRunId: postureEvalRunId.trim() || null,
                commercialHostingAttested: postureCommercialAttested,
                killSwitchDrillAttested: postureKillDrillAttested,
              }
            : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) {
        const failList = Array.isArray(data?.failures) ? `: ${(data.failures as string[]).join(', ')}` : '';
        setFeedback({
          kind: 'error',
          message: `Posture update rejected (${typeof data?.error === 'string' ? data.error : res.status}${failList}).`,
        });
        return;
      }
      setFeedback({ kind: 'ok', message: `Updated ${environment} release posture to ${targetPosture}.` });
      setPostureReason('');
      router.refresh();
    } catch {
      setFeedback({ kind: 'error', message: 'Network error updating release posture.' });
    } finally {
      setBusy(null);
    }
  }

  async function handleSetCanary(userId: string, enabled: boolean, reasonText: string) {
    const trimmedReason = reasonText.trim();
    if (!userId.trim() || !trimmedReason) {
      setFeedback({ kind: 'error', message: 'User UUID and audit reason are required for canary updates.' });
      return;
    }
    setBusy(`canary:${enabled ? 'add' : 'remove'}:${userId}`);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/ai/governance/canary', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          environment,
          userId: userId.trim(),
          enabled,
          stepUpConfirmed: enabled ? canaryStepUp : false,
          reason: trimmedReason,
          expiresAt: enabled && canaryExpiresAt.trim() ? canaryExpiresAt.trim() : null,
        }),
      });
      const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) {
        setFeedback({
          kind: 'error',
          message: `Canary update rejected (${typeof data?.error === 'string' ? data.error : res.status}).`,
        });
        return;
      }
      setFeedback({
        kind: 'ok',
        message: enabled ? `Enrolled ${userId.trim()} in ${environment} CANARY.` : `Revoked ${userId.trim()} from CANARY.`,
      });
      if (enabled) {
        setCanaryUserId('');
        setCanaryReason('');
        setCanaryExpiresAt('');
      }
      router.refresh();
    } catch {
      setFeedback({ kind: 'error', message: 'Network error updating canary allowlist.' });
    } finally {
      setBusy(null);
    }
  }

  const fieldClass =
    'mt-2 w-full h-12 rounded-xl border border-white/[0.14] bg-black px-4 text-base text-white placeholder:text-zinc-500 focus:border-white/40 focus:outline-none transition-colors';

  return (
    <div className="font-jakarta space-y-6">
      {feedback && (
        <p
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={`rounded-xl border px-5 py-4 text-base font-semibold ${
            feedback.kind === 'error'
              ? 'border-red-500/35 bg-red-500/10 text-red-200'
              : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
          }`}
        >
          {feedback.message}
        </p>
      )}

      {/* RELEASE POSTURE, CONTINUOUS F14 DRIFT GUARD & CANARY ALLOWLIST (F07 / F14) */}
      {releasePosture && (
        <section
          aria-labelledby="release-posture-heading"
          className="rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden"
        >
          <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 id="release-posture-heading" className="text-[22px] font-bold tracking-[-0.02em] text-white">
                Release Posture &amp; Continuous GO Gate ({environment})
              </h2>
              <p className="text-[14.5px] text-zinc-400 mt-0.5">
                Server-enforced 7-check GO gate + continuous F14 drift verification inside the existing 15-min reconcile schedule.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <span
                className={`rounded-full border px-3.5 py-1 text-xs font-extrabold uppercase tracking-wider ${
                  releasePosture.posture === 'GO'
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : releasePosture.posture === 'CANARY'
                      ? 'border-amber-500/40 bg-amber-500/15 text-amber-200'
                      : 'border-red-500/40 bg-red-500/15 text-red-200'
                }`}
              >
                Posture: {releasePosture.posture}
              </span>
              <span
                className={`rounded-full border px-3 py-1 text-xs font-bold ${
                  releasePosture.lastDriftStatus === 'healthy'
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                    : releasePosture.lastDriftStatus === 'drifted_reverted'
                      ? 'border-red-500/40 bg-red-500/15 text-red-200'
                      : 'border-white/[0.14] bg-black text-zinc-300'
                }`}
              >
                Drift: {releasePosture.lastDriftStatus ?? 'unchecked'}
              </span>
            </div>
          </div>

          <div className="p-6 space-y-6">
            {Array.isArray(releasePosture.lastDriftReasons) && releasePosture.lastDriftReasons.length > 0 && (
              <div role="alert" className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
                <strong>Drift / Readiness Blockers:</strong> {releasePosture.lastDriftReasons.join(', ')}
              </div>
            )}

            {(canPublish || canEmergencyDisable) && (
              <form onSubmit={handleUpdatePosture} className="grid gap-4 md:grid-cols-3 items-end">
                <div>
                  <label htmlFor="posture-select" className="block text-sm font-semibold text-zinc-200">
                    Target Posture
                  </label>
                  <select
                    id="posture-select"
                    value={targetPosture}
                    onChange={e => setTargetPosture(e.target.value as 'NO_GO' | 'CANARY' | 'GO')}
                    className={fieldClass}
                  >
                    <option value="NO_GO">NO_GO (Emergency Stop)</option>
                    <option value="CANARY">CANARY (Allowlisted Accounts Only)</option>
                    {isOwner && <option value="GO">GO (7-Check Production Gate)</option>}
                  </select>
                </div>
                <div>
                  <label htmlFor="posture-reason" className="block text-sm font-semibold text-zinc-200">
                    Audit Reason
                  </label>
                  <input
                    id="posture-reason"
                    type="text"
                    value={postureReason}
                    onChange={e => setPostureReason(e.target.value)}
                    placeholder="e.g. Maintain CANARY during Gate 1 screening"
                    className={fieldClass}
                  />
                </div>
                <div className="flex items-center gap-3">
                  {targetPosture !== 'NO_GO' && (
                    <label className="flex items-center gap-2 text-xs font-bold text-zinc-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={postureStepUp}
                        onChange={e => setPostureStepUp(e.target.checked)}
                        className="h-4 w-4 accent-white"
                      />
                      <span>MFA</span>
                    </label>
                  )}
                  <button
                    type="submit"
                    disabled={busy !== null}
                    className="h-12 flex-1 rounded-xl bg-white hover:bg-zinc-200 px-5 text-sm font-extrabold text-black transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    {busy === 'posture' ? 'Updating…' : `Set ${targetPosture}`}
                  </button>
                </div>

                {targetPosture === 'GO' && (
                  <div className="md:col-span-3 grid gap-3 rounded-xl border border-white/[0.12] bg-black p-4 md:grid-cols-3">
                    <div>
                      <label htmlFor="posture-eval-id" className="block text-xs font-semibold text-zinc-300">
                        Bound Passing Evaluation Run UUID
                      </label>
                      <input
                        id="posture-eval-id"
                        type="text"
                        value={postureEvalRunId}
                        onChange={e => setPostureEvalRunId(e.target.value)}
                        placeholder="UUID from passing evaluation run"
                        className="mt-1 w-full h-10 rounded-lg border border-white/[0.14] bg-[#07070A] px-3 text-xs font-mono text-white"
                      />
                    </div>
                    <label className="flex items-center gap-2 text-xs font-semibold text-zinc-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={postureKillDrillAttested}
                        onChange={e => setPostureKillDrillAttested(e.target.checked)}
                        className="h-4 w-4 accent-white"
                      />
                      <span>Kill-switch drill verified on current release</span>
                    </label>
                    <label className="flex items-center gap-2 text-xs font-semibold text-zinc-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={postureCommercialAttested}
                        onChange={e => setPostureCommercialAttested(e.target.checked)}
                        className="h-4 w-4 accent-white"
                      />
                      <span>Commercial hosting attested (off Vercel Hobby)</span>
                    </label>
                  </div>
                )}
              </form>
            )}

            {/* Owner-only Canary Allowlist Management */}
            {Array.isArray(canaryAllowlist) && (
              <div className="border-t border-white/[0.08] pt-5 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-base font-bold text-white">
                    Canary Allowlist ({canaryAllowlist.length})
                  </h3>
                  <span className="text-xs text-zinc-400">Owner-only per-account visibility</span>
                </div>
                {canaryAllowlist.length > 0 && (
                  <div className="space-y-2">
                    {canaryAllowlist.map(entry => (
                      <div
                        key={entry.userId}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.08] bg-black px-4 py-2.5 text-xs"
                      >
                        <div className="space-y-0.5">
                          <span className="font-mono font-bold text-white">{entry.userId}</span>
                          <p className="text-zinc-400">
                            {entry.reason}
                            {entry.expiresAt ? ` · expires ${entry.expiresAt.slice(0, 10)}` : ''}
                          </p>
                        </div>
                        {canEmergencyDisable && (
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => void handleSetCanary(entry.userId, false, 'Revoked canary access via AI Studio')}
                            className="rounded-lg border border-red-500/35 bg-red-500/10 hover:bg-red-500/20 px-3 py-1.5 text-xs font-bold text-red-200 cursor-pointer disabled:opacity-50"
                          >
                            Revoke
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {canPublish && (
                  <div className="grid gap-3 md:grid-cols-4 items-end">
                    <input
                      aria-label="Canary account UUID"
                      type="text"
                      value={canaryUserId}
                      onChange={e => setCanaryUserId(e.target.value)}
                      placeholder="Account UUID"
                      className="h-10 rounded-lg border border-white/[0.14] bg-black px-3 text-xs font-mono text-white"
                    />
                    <input
                      aria-label="Canary enrollment reason"
                      type="text"
                      value={canaryReason}
                      onChange={e => setCanaryReason(e.target.value)}
                      placeholder="Enrollment reason"
                      className="h-10 rounded-lg border border-white/[0.14] bg-black px-3 text-xs text-white"
                    />
                    <input
                      aria-label="Canary expiry ISO UTC"
                      type="text"
                      value={canaryExpiresAt}
                      onChange={e => setCanaryExpiresAt(e.target.value)}
                      placeholder="Optional expiry ISO UTC"
                      className="h-10 rounded-lg border border-white/[0.14] bg-black px-3 text-xs font-mono text-white"
                    />
                    <div className="flex items-center gap-2">
                      <label className="flex items-center gap-1.5 text-xs font-bold text-zinc-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={canaryStepUp}
                          onChange={e => setCanaryStepUp(e.target.checked)}
                          className="h-4 w-4 accent-white"
                        />
                        <span>MFA</span>
                      </label>
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleSetCanary(canaryUserId, true, canaryReason)}
                        className="h-10 flex-1 rounded-lg bg-white hover:bg-zinc-200 px-3 text-xs font-extrabold text-black cursor-pointer disabled:opacity-50"
                      >
                        Enroll Canary
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {/* UNIFIED RELEASES TABLE (3 Real UX Variants: Editorial Tables, Split Workspace, Top-Nav Command) */}
      {(() => {
        const isFramed = variant === 'topnav';
        const isSplit = false;
        const sectionWrapCls =
          'rounded-2xl border border-white/[0.11] bg-[#07070A] shadow-[0_18px_36px_-15px_rgba(0,0,0,0.9),inset_0_1px_0_0_rgba(255,255,255,0.06)] overflow-hidden';
        const headerCls =
          'px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex flex-wrap items-center justify-between gap-4';

        const selectedRev =
          revisions.find(r => r.revisionId === selectedRowId) ?? revisions[0] ?? null;

        const releasesTable = (
          <section aria-labelledby="releases-heading" className={sectionWrapCls}>
            <div className={headerCls}>
              <div>
                <h2 id="releases-heading" className="text-[22px] font-bold tracking-[-0.02em] text-white">
                  Releases ({revisions.length})
                </h2>
                <p className="text-[15px] text-zinc-400 mt-0.5">
                  Release pipeline: Draft → Validated → Reviewed → Live.
                </p>
              </div>
              <span className="rounded-full border border-white/[0.14] bg-[#000000] px-4 py-1.5 text-[14px] font-bold text-zinc-200 tabular-nums">
                Generation {activeGeneration}
              </span>
            </div>

            {revisions.length === 0 ? (
              <div className="px-6 py-10 space-y-1.5">
                <p className="text-[18px] font-bold text-white">No configuration releases yet</p>
                <p className="text-[15.5px] text-zinc-400">
                  Save a draft under <strong className="text-white">Profiles &amp; Prompts</strong> to start your first release.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-y border-white/[0.10] bg-[#0a0a0d] text-[13.5px] font-bold uppercase tracking-[0.06em] text-zinc-400">
                      <th className="py-3.5 px-5">Version</th>
                      <th className="py-3.5 px-5">Primary Model</th>
                      <th className="py-3.5 px-5">Status</th>
                      {!isSplit && <th className="py-3.5 px-5">Review</th>}
                      {!isSplit && <th className="py-3.5 px-5 text-right">Actions</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.08]">
                    {revisions.map(rev => {
                      const reviewReady =
                        rev.reviewCurrent &&
                        rev.evaluatedGeneration === activeGeneration &&
                        rev.evaluatedBinding !== null;
                      const isLive = rev.status === 'published' || rev.status === 'active';
                      const cfg = normalizeStudioConfig(rev.configJson);
                      const primaryEp = cfg.routing.routineTutorEndpointId
                        ? endpointMap.get(cfg.routing.routineTutorEndpointId)
                        : undefined;
                      const activeRow = isSplit && selectedRev?.revisionId === rev.revisionId;

                      return (
                        <tr
                          key={rev.revisionId}
                          onClick={isSplit ? () => setSelectedRowId(rev.revisionId) : undefined}
                          className={`${isSplit ? 'cursor-pointer' : ''} ${
                            activeRow ? 'bg-white/[0.07]' : 'hover:bg-white/[0.03]'
                          } transition-colors`}
                        >
                          <td className="py-4 px-5 whitespace-nowrap">
                            <span className="text-[17px] font-bold text-white tabular-nums">v{rev.versionNumber}</span>
                            <span className="ml-2 text-[13.5px] text-zinc-400 font-mono">r{rev.draftRevision}</span>
                          </td>

                          <td className="py-4 px-5">
                            <div className="flex items-center gap-3 min-w-0">
                              <ModelProviderBadge
                                provider={primaryEp?.provider}
                                modelRevision={primaryEp?.modelRevision ?? (cfg.routing.routineTutorEndpointId ?? 'local')}
                                size="sm"
                              />
                              <div className="min-w-0">
                                <div className="text-[15.5px] font-semibold text-white truncate">
                                  {cfg.routing.routineTutorEndpointId ?? 'Local search only'}
                                </div>
                                <div className="text-[13.5px] text-zinc-400 font-mono">
                                  k={cfg.retrieval.rrfK} · {cfg.retrieval.maxEvidenceSpans} spans
                                </div>
                              </div>
                            </div>
                          </td>

                          <td className="py-4 px-5 whitespace-nowrap">
                            <span
                              className={`inline-flex rounded-full border px-3.5 py-1 text-[13.5px] font-bold capitalize ${getRevisionStatusBadge(rev.status)}`}
                            >
                              {rev.status}
                            </span>
                          </td>

                          {!isSplit && (
                            <td className="py-4 px-5 whitespace-nowrap">
                              {reviewReady ? (
                                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/12 border border-emerald-500/35 px-3.5 py-1 text-[13.5px] font-bold text-emerald-300">
                                  <CheckCircle2 className="w-3.5 h-3.5" />
                                  Approved
                                </span>
                              ) : rev.validationErrors.length > 0 ? (
                                <span className="text-[14px] font-semibold text-rose-300">
                                  {rev.validationErrors[0]}
                                </span>
                              ) : !isLive ? (
                                <span className="text-[14.5px] text-zinc-400">
                                  {rev.validationPassed ? 'Awaiting review' : 'Needs validation'}
                                </span>
                              ) : (
                                <span className="text-[14.5px] font-semibold text-emerald-400">Live</span>
                              )}
                            </td>
                          )}

                          {!isSplit && (
                            <td className="py-4 px-5 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-2">
                                <button
                                  type="button"
                                  disabled={busy !== null}
                                  onClick={() => openInspector(rev.revisionId)}
                                  className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-3.5 py-1.5 text-[14px] font-bold text-zinc-200 transition-colors disabled:opacity-50 cursor-pointer"
                                >
                                  <Eye className="w-4 h-4" />
                                  <span>Inspect</span>
                                </button>

                                {canEdit && (rev.status === 'draft' || rev.status === 'validated') && (
                                  <>
                                    {onEditRevision && (
                                      <button
                                        type="button"
                                        disabled={busy !== null}
                                        onClick={() => onEditRevision(rev.revisionId)}
                                        className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] px-3.5 py-1.5 text-[14px] font-bold text-white transition-colors disabled:opacity-50 cursor-pointer"
                                      >
                                        <Edit3 className="w-3.5 h-3.5" />
                                        <span>Edit</span>
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      disabled={busy !== null}
                                      onClick={() => void handleValidate(rev)}
                                      className="rounded-full border border-emerald-500/35 bg-emerald-500/12 hover:bg-emerald-500/20 px-3.5 py-1.5 text-[14px] font-bold text-emerald-300 transition-colors disabled:opacity-50 cursor-pointer"
                                    >
                                      {busy === `validate:${rev.revisionId}` ? 'Validating...' : 'Validate'}
                                    </button>
                                  </>
                                )}

                                {canPublish && rev.status === 'validated' && reviewReady && (
                                  <button
                                    type="button"
                                    disabled={busy !== null}
                                    onClick={() => {
                                      setConfirmError(null);
                                      setPendingAction({ kind: 'publish', rev });
                                    }}
                                    className="rounded-full bg-white hover:bg-zinc-200 px-4 py-1.5 text-[14px] font-bold text-black transition-colors disabled:opacity-50 cursor-pointer"
                                  >
                                    Publish
                                  </button>
                                )}

                                {canPublish && rev.status === 'superseded' && rev.reviewCurrent && (
                                  <button
                                    type="button"
                                    disabled={busy !== null}
                                    onClick={() => {
                                      setConfirmError(null);
                                      setPendingAction({ kind: 'rollback', rev });
                                    }}
                                    className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/35 bg-rose-500/12 hover:bg-rose-500/20 px-3.5 py-1.5 text-[14px] font-bold text-rose-300 transition-colors disabled:opacity-50 cursor-pointer"
                                  >
                                    <RotateCcw className="w-3.5 h-3.5" />
                                    <span>Rollback</span>
                                  </button>
                                )}
                              </div>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        );

        if (!isSplit) return releasesTable;

        const selCfg = selectedRev ? normalizeStudioConfig(selectedRev.configJson) : null;
        const selReviewReady = selectedRev
          ? selectedRev.reviewCurrent &&
            selectedRev.evaluatedGeneration === activeGeneration &&
            selectedRev.evaluatedBinding !== null
          : false;

        return (
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-7 items-start">
            <div className="xl:col-span-7">{releasesTable}</div>
            <aside className="xl:col-span-5 rounded-2xl border border-white/[0.12] bg-[#050507] p-6 space-y-5 sticky top-6">
              {selectedRev && selCfg ? (
                <>
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="text-[13px] font-bold uppercase tracking-[0.06em] text-zinc-400">
                        Selected Release
                      </p>
                      <h3 className="text-[24px] font-bold text-white tabular-nums mt-0.5">
                        v{selectedRev.versionNumber}{' '}
                        <span className="text-[15px] font-mono text-zinc-400">r{selectedRev.draftRevision}</span>
                      </h3>
                    </div>
                    <span
                      className={`inline-flex rounded-full border px-3.5 py-1 text-[13.5px] font-bold capitalize ${getRevisionStatusBadge(selectedRev.status)}`}
                    >
                      {selectedRev.status}
                    </span>
                  </div>

                  <dl className="divide-y divide-white/[0.08] text-[15px]">
                    <div className="py-3 flex justify-between gap-4">
                      <dt className="text-zinc-400">Primary Model</dt>
                      <dd className="font-semibold text-white truncate max-w-[220px]">
                        {selCfg.routing.routineTutorEndpointId ?? 'Local search only'}
                      </dd>
                    </div>
                    <div className="py-3 flex justify-between gap-4">
                      <dt className="text-zinc-400">Backup Model</dt>
                      <dd className="text-zinc-200 truncate max-w-[220px]">
                        {selCfg.routing.routineTutorBackupEndpointId ?? 'None'}
                      </dd>
                    </div>
                    <div className="py-3 flex justify-between gap-4">
                      <dt className="text-zinc-400">Retrieval</dt>
                      <dd className="font-mono text-[14px] text-zinc-200">
                        k={selCfg.retrieval.rrfK} · {selCfg.retrieval.maxEvidenceSpans} spans
                      </dd>
                    </div>
                    <div className="py-3 flex justify-between gap-4">
                      <dt className="text-zinc-400">Review Check</dt>
                      <dd className={selReviewReady ? 'font-bold text-emerald-400' : 'text-zinc-300'}>
                        {selReviewReady
                          ? 'Approved'
                          : selectedRev.validationPassed
                            ? 'Awaiting review'
                            : 'Needs validation'}
                      </dd>
                    </div>
                  </dl>

                  {selectedRev.validationErrors.length > 0 && (
                    <div className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-4 py-3 text-[14.5px] font-semibold text-rose-200">
                      {selectedRev.validationErrors.join('; ')}
                    </div>
                  )}

                  <div className="flex flex-wrap gap-2.5 pt-2">
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => openInspector(selectedRev.revisionId)}
                      className="flex-1 inline-flex items-center justify-center gap-2 rounded-full border border-white/[0.16] bg-[#000000] hover:bg-white/[0.08] py-2.5 px-4 text-[14.5px] font-bold text-white cursor-pointer"
                    >
                      <Eye className="w-4 h-4" />
                      <span>Inspect Checks</span>
                    </button>
                    {canEdit && (selectedRev.status === 'draft' || selectedRev.status === 'validated') && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void handleValidate(selectedRev)}
                        className="flex-1 rounded-full border border-emerald-500/35 bg-emerald-500/12 hover:bg-emerald-500/20 py-2.5 px-4 text-[14.5px] font-bold text-emerald-300 cursor-pointer"
                      >
                        {busy === `validate:${selectedRev.revisionId}` ? 'Validating...' : 'Validate'}
                      </button>
                    )}
                    {canPublish && selectedRev.status === 'validated' && selReviewReady && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => {
                          setConfirmError(null);
                          setPendingAction({ kind: 'publish', rev: selectedRev });
                        }}
                        className="w-full rounded-full bg-white hover:bg-zinc-200 py-2.5 px-4 text-[15px] font-bold text-black cursor-pointer"
                      >
                        Publish Live
                      </button>
                    )}
                    {canPublish && selectedRev.status === 'superseded' && selectedRev.reviewCurrent && (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => {
                          setConfirmError(null);
                          setPendingAction({ kind: 'rollback', rev: selectedRev });
                        }}
                        className="w-full inline-flex items-center justify-center gap-2 rounded-full border border-rose-500/35 bg-rose-500/12 hover:bg-rose-500/20 py-2.5 px-4 text-[15px] font-bold text-rose-300 cursor-pointer"
                      >
                        <RotateCcw className="w-4 h-4" />
                        <span>Rollback to v{selectedRev.versionNumber}</span>
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <div className="space-y-2">
                  <p className="text-[13px] font-bold uppercase tracking-[0.06em] text-zinc-400">Release Inspector</p>
                  <p className="text-[15.5px] text-zinc-300">
                    Currently running in local search-only baseline. Save a draft under Profiles &amp; Prompts to stage your first release.
                  </p>
                </div>
              )}
            </aside>
          </div>
        );
      })()}

      {/* PORTALED RELEASE INSPECTOR MODAL */}
      {inspectedRevisionId &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Release Governance Inspector"
            className="fixed inset-0 z-[100] flex items-center justify-center p-4 sm:p-6"
          >
            <div
              className="fixed inset-0 bg-black/80 backdrop-blur-sm"
              onClick={() => {
                if (busy === null) {
                  setInspectedRevisionId(null);
                  setSnapshot(null);
                }
              }}
              aria-hidden="true"
            />
            <div className="font-jakarta relative z-10 w-full max-w-4xl max-h-[92vh] overflow-y-auto rounded-2xl border border-white/[0.15] bg-[#07070A] shadow-[0_32px_80px_rgba(0,0,0,0.96)]">
              <div className="px-7 py-5 bg-[#09090D] border-b border-white/[0.09] flex items-center justify-between gap-4 sticky top-0 z-10">
                <h3 className="text-[22px] font-extrabold tracking-[-0.02em] text-white">
                  Evaluation Runs &amp; Release Approvals
                </h3>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => {
                    setInspectedRevisionId(null);
                    setSnapshot(null);
                  }}
                  aria-label="Close release inspector"
                  className="w-10 h-10 rounded-xl border border-white/[0.15] bg-[#000000] hover:bg-white/[0.08] flex items-center justify-center text-zinc-200 hover:text-white cursor-pointer shrink-0"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-7 space-y-6">
                {modalFeedback && (
                  <p
                    role={modalFeedback.kind === 'error' ? 'alert' : 'status'}
                    className={`rounded-xl border px-5 py-4 text-base font-semibold ${
                      modalFeedback.kind === 'error'
                        ? 'border-red-500/35 bg-red-500/10 text-red-200'
                        : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                    }`}
                  >
                    {modalFeedback.message}
                  </p>
                )}

                {!snapshot ? (
                  <p className="text-base text-zinc-400">
                    {busy === 'load' ? 'Loading governance snapshot...' : 'No snapshot loaded.'}
                  </p>
                ) : (
                  <div className="space-y-6">
                    <div
                      className={`rounded-2xl border overflow-hidden bg-black ${
                        snapshot.reviewCurrent ? 'border-white/[0.12]' : 'border-red-500/35'
                      }`}
                    >
                      <div className="grid grid-cols-1 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-white/[0.08] border-b border-white/[0.08]">
                        <div className="px-5 py-4 space-y-1">
                          <p className="text-sm font-semibold text-zinc-400">Revision</p>
                          <p className="text-2xl font-bold text-white tabular-nums">
                            v{snapshot.versionNumber}{' '}
                            <span className="text-base font-semibold text-zinc-400">(r{snapshot.draftRevision})</span>
                          </p>
                        </div>
                        <div className="px-5 py-4 space-y-1">
                          <p className="text-sm font-semibold text-zinc-400">Status</p>
                          <p className="text-2xl font-bold text-white capitalize">{snapshot.status}</p>
                        </div>
                        <div className="px-5 py-4 space-y-1">
                          <p className="text-sm font-semibold text-zinc-400">Generation</p>
                          <p className="text-2xl font-bold text-white tabular-nums">{snapshot.activeGeneration}</p>
                        </div>
                        <div className="px-5 py-4 space-y-1">
                          <p className="text-sm font-semibold text-zinc-400">Approval Status</p>
                          <p
                            className={`text-lg font-bold ${
                              snapshot.reviewCurrent ? 'text-emerald-400' : 'text-red-400'
                            }`}
                          >
                            Review Current: {snapshot.reviewCurrent ? 'YES' : 'NO'}
                          </p>
                        </div>
                      </div>
                      <p className="px-5 py-3.5 font-mono text-sm text-zinc-400 break-all">
                        Live Review Binding: {snapshot.liveReviewBinding}
                      </p>
                    </div>

                    <div className="grid gap-6 lg:grid-cols-2">
                      <div className="rounded-2xl border border-white/[0.10] bg-black overflow-hidden">
                        <div className="px-5 py-4 border-b border-white/[0.08] bg-white/[0.015]">
                          <h4 className="text-lg font-bold text-white">
                            Evaluation Runs ({snapshot.evaluationRuns.length})
                          </h4>
                        </div>
                        {snapshot.evaluationRuns.length === 0 ? (
                          <p className="p-5 text-base text-zinc-400">No evaluation runs recorded yet.</p>
                        ) : (
                          <ul className="divide-y divide-white/[0.08]">
                            {snapshot.evaluationRuns.map(run => (
                              <li key={run.evaluationRunId} className="px-5 py-4 space-y-1">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-mono text-[15px] font-bold text-white">
                                    {run.corpusId} · {run.scorerVersion}
                                  </span>
                                  <span
                                    className={`rounded-full border px-3 py-0.5 text-sm font-bold ${
                                      run.passed
                                        ? 'border-white/[0.14] bg-white/[0.06] text-zinc-200'
                                        : 'border-red-500/35 bg-red-500/10 text-red-300'
                                    }`}
                                  >
                                    {run.passed ? 'PASS' : 'FAIL'}
                                  </span>
                                </div>
                                <p className="text-base text-zinc-300">{run.reason}</p>
                                <p className="font-mono text-sm text-zinc-500">
                                  {run.createdAt} · gen {run.baseGeneration}
                                </p>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>

                      <div className="rounded-2xl border border-white/[0.10] bg-black overflow-hidden">
                        <div className="px-5 py-4 border-b border-white/[0.08] bg-white/[0.015]">
                          <h4 className="text-lg font-bold text-white">
                            Release Decisions ({snapshot.releaseApprovals.length})
                          </h4>
                        </div>
                        {snapshot.releaseApprovals.length === 0 ? (
                          <p className="p-5 text-base text-zinc-400">No approval or rejection recorded yet.</p>
                        ) : (
                          <ul className="divide-y divide-white/[0.08]">
                            {snapshot.releaseApprovals.map(item => (
                              <li key={item.approvalId} className="px-5 py-4 space-y-1">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-base font-bold text-white">{item.approverRole}</span>
                                  <span
                                    className={`rounded-full border px-3 py-0.5 text-sm font-bold uppercase ${
                                      item.decision === 'approved'
                                        ? 'border-white/[0.14] bg-white/[0.06] text-zinc-200'
                                        : 'border-red-500/35 bg-red-500/10 text-red-300'
                                    }`}
                                  >
                                    {item.decision}
                                  </span>
                                </div>
                                <p className="text-base text-zinc-300">{item.rationale}</p>
                                <p className="font-mono text-sm text-zinc-500">
                                  {item.createdAt} · gen {item.baseGeneration}
                                </p>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>

                    {!canRecordEval && !canApproveRelease && (
                      <p className="text-[15px] text-zinc-400">
                        Independent <strong className="text-zinc-200">evaluator</strong> role required to record evaluation runs or release approvals (four-eyes separation of duties).
                      </p>
                    )}

                    {canApproveRelease && (
                      <form
                        onSubmit={handleSubmitApproval}
                        className="space-y-5 rounded-2xl border border-white/[0.10] bg-black p-6"
                      >
                        <h4 className="text-lg font-bold text-white">Submit Release Decision (Evaluator)</h4>
                        <div className="grid gap-4 md:grid-cols-2">
                          <label className="text-base font-semibold text-zinc-200">
                            Decision
                            <select
                              value={approvalDecision}
                              onChange={e => setApprovalDecision(e.target.value as 'approved' | 'rejected')}
                              className={fieldClass}
                            >
                              <option value="approved">Approved</option>
                              <option value="rejected">Rejected</option>
                            </select>
                          </label>
                          <label className="text-base font-semibold text-zinc-200">
                            Evaluation Run ID
                            <input
                              type="text"
                              required={approvalDecision === 'approved'}
                              value={approvalEvalId}
                              onChange={e => setApprovalEvalId(e.target.value)}
                              className={`${fieldClass} font-mono`}
                            />
                          </label>
                        </div>
                        <label className="block text-base font-semibold text-zinc-200">
                          Review Rationale
                          <input
                            type="text"
                            required
                            value={approvalRationale}
                            onChange={e => setApprovalRationale(e.target.value)}
                            className={fieldClass}
                          />
                        </label>
                        <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-white/[0.08]">
                          <label className="flex items-center gap-3 text-base font-medium text-zinc-200 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={approvalStepUp}
                              onChange={e => setApprovalStepUp(e.target.checked)}
                              className="h-4 w-4 accent-white"
                            />
                            Confirm MFA (aal2)
                          </label>
                          <button
                            type="submit"
                            disabled={busy !== null}
                            className="rounded-lg bg-white hover:bg-zinc-200 px-5 py-2.5 text-[14px] font-semibold text-black transition-colors duration-150 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
                          >
                            Record Release Decision
                          </button>
                        </div>
                      </form>
                    )}

                    {canRecordEval && (
                      <div className="border-t border-white/[0.08] pt-4">
                        <button
                          type="button"
                          onClick={() => setShowManualEvalForm(prev => !prev)}
                          aria-expanded={showManualEvalForm}
                          className="inline-flex items-center gap-2 text-[15px] font-bold text-zinc-300 hover:text-white transition-colors cursor-pointer"
                        >
                          <ChevronDown
                            className={`w-[18px] h-[18px] transition-transform ${showManualEvalForm ? 'rotate-180' : ''}`}
                          />
                          <span>Advanced: Record Manual Evaluation Run</span>
                        </button>

                        {showManualEvalForm && (
                          <form
                            onSubmit={handleRecordEvaluation}
                            className="mt-4 space-y-5 rounded-2xl border border-white/[0.10] bg-black p-6"
                          >
                            <div className="grid gap-4 md:grid-cols-3">
                              <label className="text-base font-semibold text-zinc-200">
                                Corpus ID
                                <input
                                  type="text"
                                  required
                                  value={corpusId}
                                  onChange={e => setCorpusId(e.target.value)}
                                  className={fieldClass}
                                />
                              </label>
                              <label className="text-base font-semibold text-zinc-200">
                                Scorer Version
                                <input
                                  type="text"
                                  required
                                  value={scorerVersion}
                                  onChange={e => setScorerVersion(e.target.value)}
                                  className={fieldClass}
                                />
                              </label>
                              <label className="text-base font-semibold text-zinc-200">
                                Outcome
                                <select
                                  value={evalPassed ? 'pass' : 'fail'}
                                  onChange={e => setEvalPassed(e.target.value === 'pass')}
                                  className={fieldClass}
                                >
                                  <option value="pass">PASS</option>
                                  <option value="fail">FAIL</option>
                                </select>
                              </label>
                            </div>
                            <div className="grid gap-4 md:grid-cols-2">
                              <label className="text-base font-semibold text-zinc-200">
                                Corpus SHA-256 (64 hex)
                                <input
                                  type="text"
                                  required
                                  value={corpusDigest}
                                  onChange={e => setCorpusDigest(e.target.value)}
                                  className={`${fieldClass} font-mono`}
                                />
                              </label>
                              <label className="text-base font-semibold text-zinc-200">
                                Report SHA-256 (64 hex)
                                <input
                                  type="text"
                                  required
                                  value={reportDigest}
                                  onChange={e => setReportDigest(e.target.value)}
                                  className={`${fieldClass} font-mono`}
                                />
                              </label>
                            </div>
                            <div className="grid gap-4 sm:grid-cols-5">
                              <label className="text-base font-semibold text-zinc-200">
                                Total
                                <input type="number" min={1} value={totalCases} onChange={e => setTotalCases(e.target.value)} className={fieldClass} />
                              </label>
                              <label className="text-base font-semibold text-zinc-200">
                                Passed
                                <input type="number" min={0} value={passedCases} onChange={e => setPassedCases(e.target.value)} className={fieldClass} />
                              </label>
                              <label className="text-base font-semibold text-zinc-200">
                                Wrong Top
                                <input type="number" min={0} value={wrongTopPages} onChange={e => setWrongTopPages(e.target.value)} className={fieldClass} />
                              </label>
                              <label className="text-base font-semibold text-zinc-200">
                                Extra Pages
                                <input type="number" min={0} value={extraPages} onChange={e => setExtraPages(e.target.value)} className={fieldClass} />
                              </label>
                              <label className="text-base font-semibold text-zinc-200">
                                False Refusals
                                <input type="number" min={0} value={falseRefusals} onChange={e => setFalseRefusals(e.target.value)} className={fieldClass} />
                              </label>
                            </div>
                            <label className="block text-base font-semibold text-zinc-200">
                              Audit Reason
                              <input
                                type="text"
                                required
                                value={evalReason}
                                onChange={e => setEvalReason(e.target.value)}
                                className={fieldClass}
                              />
                            </label>
                            <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-white/[0.08]">
                              <label className="flex items-center gap-3 text-base font-medium text-zinc-200 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={evalStepUp}
                                  onChange={e => setEvalStepUp(e.target.checked)}
                                  className="h-4 w-4 accent-white"
                                />
                                Confirm MFA (aal2)
                              </label>
                              <button
                                type="submit"
                                disabled={busy !== null}
                                className="rounded-lg bg-white hover:bg-zinc-200 px-5 py-2.5 text-[14px] font-semibold text-black transition-colors duration-150 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
                              >
                                Record Evaluation Run
                              </button>
                            </div>
                          </form>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* CONFIRMATION MODAL FOR PUBLISH / ROLLBACK */}
      {pendingAction && (
        <AiStudioConfirmModal
          open={true}
          title={
            pendingAction.kind === 'publish'
              ? `Publish Release v${pendingAction.rev.versionNumber}`
              : `Rollback to Release v${pendingAction.rev.versionNumber}`
          }
          description={
            pendingAction.kind === 'publish'
              ? 'Activates this validated and evaluator-approved configuration for live traffic.'
              : 'Restores this previously qualified revision as the active live configuration.'
          }
          confirmLabel={pendingAction.kind === 'publish' ? 'Publish Live' : 'Confirm Rollback'}
          tone={pendingAction.kind === 'rollback' ? 'danger' : 'emerald'}
          requireStepUp={true}
          reasonPlaceholder={
            pendingAction.kind === 'publish' ? 'e.g. Approved pilot rollout' : 'e.g. Revert regression in latest release'
          }
          busy={busy !== null}
          errorText={confirmError}
          onClose={() => {
            setPendingAction(null);
            setConfirmError(null);
          }}
          onConfirm={handleConfirmReleaseAction}
        />
      )}
    </div>
  );
}
