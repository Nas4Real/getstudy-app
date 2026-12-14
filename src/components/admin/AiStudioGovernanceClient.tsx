'use client';

import { useEffect, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { canRolePerform } from '@/lib/ai/studio';

export interface GovernanceRevisionSummary {
  readonly revisionId: string;
  readonly versionNumber: number;
  readonly draftRevision: number;
  readonly status: string;
  readonly validationPassed: boolean;
  readonly evaluatedBinding: string | null;
  readonly evaluatedGeneration: number | null;
}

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
  readonly actorRole: string;
  readonly activeGeneration: number;
  readonly revisions: readonly GovernanceRevisionSummary[];
  readonly initialSelectedRevisionId?: string;
}

export function AiStudioGovernanceClient({
  actorRole,
  activeGeneration,
  revisions,
  initialSelectedRevisionId,
}: Props) {
  const router = useRouter();
  const canRecordEval = canRolePerform(actorRole, 'ai.eval.record');
  const canApproveRelease = canRolePerform(actorRole, 'ai.release.approve');

  const [selectedRevisionId, setSelectedRevisionId] = useState<string>(
    () => initialSelectedRevisionId || revisions[0]?.revisionId || '',
  );

  useEffect(() => {
    if (initialSelectedRevisionId) {
      setSelectedRevisionId(initialSelectedRevisionId);
    }
  }, [initialSelectedRevisionId]);
  const [snapshot, setSnapshot] = useState<GovernanceSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);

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

  const loadGovernance = useCallback(async (revisionId: string, preserveFeedback = false) => {
    if (!revisionId) return;
    setBusy(true);
    if (!preserveFeedback) {
      setFeedback(null);
    }
    try {
      const res = await fetch(`/api/admin/ai/revisions/${encodeURIComponent(revisionId)}/governance`, {
        method: 'GET',
        cache: 'no-store',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || typeof data.error === 'string') {
        setFeedback({ kind: 'error', message: `Governance load failed: ${data?.error ?? res.status}` });
        return;
      }
      setSnapshot(data as GovernanceSnapshot);
      const firstPassing = (data.evaluationRuns as EvaluationRunItem[] | undefined)?.find(
        run => run.passed && run.reviewBinding === data.liveReviewBinding,
      );
      setApprovalEvalId(firstPassing?.evaluationRunId ?? '');
    } catch {
      setFeedback({ kind: 'error', message: 'Network error loading release governance.' });
    } finally {
      setBusy(false);
    }
  }, []);

  async function handleRecordEvaluation(event: React.FormEvent) {
    event.preventDefault();
    if (!snapshot) return;
    setBusy(true);
    setFeedback(null);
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
        setFeedback({ kind: 'error', message: `Evaluation rejected: ${data?.error ?? res.status}${detail}` });
        return;
      }
      setFeedback({
        kind: 'ok',
        message: `Recorded evaluation ${data.evaluationRunId} (${data.passed ? 'PASS' : 'FAIL'}).`,
      });
      setEvalReason('');
      await loadGovernance(snapshot.revisionId, true);
      router.refresh();
    } catch {
      setFeedback({ kind: 'error', message: 'Network error recording evaluation run.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitApproval(event: React.FormEvent) {
    event.preventDefault();
    if (!snapshot) return;
    setBusy(true);
    setFeedback(null);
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
        setFeedback({ kind: 'error', message: `Approval decision rejected: ${data?.error ?? res.status}` });
        return;
      }
      setFeedback({
        kind: 'ok',
        message: `Recorded independent ${data.decision} decision (${data.approvalId}).`,
      });
      setApprovalRationale('');
      await loadGovernance(snapshot.revisionId, true);
      router.refresh();
    } catch {
      setFeedback({ kind: 'error', message: 'Network error submitting release decision.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-labelledby="governance-heading"
      className="rounded-2xl bg-[#050507] border border-white/[0.16] overflow-hidden"
    >
      <div className="px-6 py-4 bg-[#000000] border-b border-white/[0.12] flex flex-wrap items-center justify-between gap-4">
        <h2 id="governance-heading" className="text-base font-extrabold uppercase tracking-[0.06em] text-white">
          Evaluation Runs &amp; Release Approvals
        </h2>
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="governance-rev-select" className="sr-only">
            Select revision
          </label>
          <select
            id="governance-rev-select"
            value={selectedRevisionId}
            onChange={e => setSelectedRevisionId(e.target.value)}
            disabled={busy || revisions.length === 0}
            className="rounded-xl border border-white/[0.16] bg-[#000000] px-4 py-2 text-sm font-semibold text-white focus:border-white/40 focus:outline-none"
          >
            {revisions.length === 0 ? (
              <option value="">No revisions</option>
            ) : (
              revisions.map(rev => (
                <option key={rev.revisionId} value={rev.revisionId}>
                  v{rev.versionNumber} (r{rev.draftRevision}) · {rev.status}
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            disabled={busy || !selectedRevisionId}
            onClick={() => void loadGovernance(selectedRevisionId)}
            className="rounded-full bg-white hover:bg-zinc-200 px-5 py-2 text-sm font-bold text-black transition-colors disabled:opacity-50 cursor-pointer"
          >
            Inspect Governance
          </button>
        </div>
      </div>

      <div className="p-6 space-y-6">
        {feedback && (
          <p
            role={feedback.kind === 'error' ? 'alert' : 'status'}
            className={`rounded-xl border px-4 py-3 text-sm font-semibold ${
              feedback.kind === 'error'
                ? 'border-red-500/40 bg-red-500/15 text-red-200'
                : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
            }`}
          >
            {feedback.message}
          </p>
        )}

        {!snapshot ? (
          <p className="text-base text-zinc-400">
            Select a configuration revision above and click <strong className="text-white">Inspect Governance</strong> to view its evaluation proof and approval status.
          </p>
        ) : (
          <div className="space-y-6">
            <div
              className={`rounded-xl border p-5 space-y-3 ${
                snapshot.reviewCurrent
                  ? 'border-emerald-500/40 bg-[#000000]'
                  : 'border-red-500/40 bg-[#000000]'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-4 text-sm sm:text-[15px] text-zinc-200">
                  <span>
                    Revision <strong className="text-white">v{snapshot.versionNumber}</strong> (r{snapshot.draftRevision})
                  </span>
                  <span>
                    Status <strong className="text-white">{snapshot.status}</strong>
                  </span>
                  <span>
                    Generation <strong className="text-white">{snapshot.activeGeneration}</strong>
                  </span>
                </div>
                <span
                  className={`inline-flex items-center gap-2 rounded-full border px-3.5 py-1 text-sm font-bold ${
                    snapshot.reviewCurrent
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                      : 'border-red-500/40 bg-red-500/15 text-red-300'
                  }`}
                >
                  Review Current: {snapshot.reviewCurrent ? 'YES' : 'NO'}
                </span>
              </div>
              <p className="font-mono text-xs text-zinc-400 break-all">
                Live Review Binding: {snapshot.liveReviewBinding}
              </p>
            </div>

            <div className="grid gap-5 lg:grid-cols-2">
              <div className="rounded-xl border border-white/[0.12] bg-[#000000] p-5">
                <h3 className="text-sm font-extrabold uppercase tracking-[0.06em] text-zinc-300">
                  Evaluation Runs ({snapshot.evaluationRuns.length})
                </h3>
                {snapshot.evaluationRuns.length === 0 ? (
                  <p className="mt-3 text-sm text-zinc-400">No evaluation runs recorded yet.</p>
                ) : (
                  <ul className="mt-3 space-y-3">
                    {snapshot.evaluationRuns.map(run => (
                      <li key={run.evaluationRunId} className="rounded-xl border border-white/[0.10] bg-[#050507] p-3.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-sm font-bold text-white">
                            {run.corpusId} · {run.scorerVersion}
                          </span>
                          <span
                            className={`rounded-full border px-2.5 py-0.5 text-xs font-bold ${
                              run.passed
                                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                : 'border-red-500/40 bg-red-500/15 text-red-300'
                            }`}
                          >
                            {run.passed ? 'PASS' : 'FAIL'}
                          </span>
                        </div>
                        <p className="mt-1.5 text-sm text-zinc-300">{run.reason}</p>
                        <p className="mt-1 font-mono text-xs text-zinc-500">
                          {run.createdAt} · gen {run.baseGeneration}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="rounded-xl border border-white/[0.12] bg-[#000000] p-5">
                <h3 className="text-sm font-extrabold uppercase tracking-[0.06em] text-zinc-300">
                  Release Decisions ({snapshot.releaseApprovals.length})
                </h3>
                {snapshot.releaseApprovals.length === 0 ? (
                  <p className="mt-3 text-sm text-zinc-400">No approval or rejection recorded yet.</p>
                ) : (
                  <ul className="mt-3 space-y-3">
                    {snapshot.releaseApprovals.map(item => (
                      <li key={item.approvalId} className="rounded-xl border border-white/[0.10] bg-[#050507] p-3.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-bold text-white">{item.approverRole}</span>
                          <span
                            className={`rounded-full border px-2.5 py-0.5 text-xs font-bold uppercase ${
                              item.decision === 'approved'
                                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                : 'border-red-500/40 bg-red-500/15 text-red-300'
                            }`}
                          >
                            {item.decision}
                          </span>
                        </div>
                        <p className="mt-1.5 text-sm text-zinc-300">{item.rationale}</p>
                        <p className="mt-1 font-mono text-xs text-zinc-500">
                          {item.createdAt} · gen {item.baseGeneration}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {canRecordEval && (
              <form
                onSubmit={handleRecordEvaluation}
                className="space-y-4 rounded-xl border border-white/[0.12] bg-[#000000] p-5"
              >
                <h3 className="text-base font-bold text-white">Record Evaluation Run (Evaluator · aal2)</h3>
                <div className="grid gap-4 md:grid-cols-3">
                  <label className="text-sm font-semibold text-zinc-300">
                    Corpus ID
                    <input
                      type="text"
                      required
                      value={corpusId}
                      onChange={e => setCorpusId(e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3.5 py-2.5 text-sm text-white"
                    />
                  </label>
                  <label className="text-sm font-semibold text-zinc-300">
                    Scorer Version
                    <input
                      type="text"
                      required
                      value={scorerVersion}
                      onChange={e => setScorerVersion(e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3.5 py-2.5 text-sm text-white"
                    />
                  </label>
                  <label className="text-sm font-semibold text-zinc-300">
                    Outcome
                    <select
                      value={evalPassed ? 'pass' : 'fail'}
                      onChange={e => setEvalPassed(e.target.value === 'pass')}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3.5 py-2.5 text-sm text-white"
                    >
                      <option value="pass">PASS</option>
                      <option value="fail">FAIL</option>
                    </select>
                  </label>
                </div>
                <div className="grid gap-4 md:grid-cols-2">
                  <label className="text-sm font-semibold text-zinc-300">
                    Corpus SHA-256 (64 hex)
                    <input
                      type="text"
                      required
                      value={corpusDigest}
                      onChange={e => setCorpusDigest(e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3.5 py-2.5 font-mono text-sm text-white"
                    />
                  </label>
                  <label className="text-sm font-semibold text-zinc-300">
                    Report SHA-256 (64 hex)
                    <input
                      type="text"
                      required
                      value={reportDigest}
                      onChange={e => setReportDigest(e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3.5 py-2.5 font-mono text-sm text-white"
                    />
                  </label>
                </div>
                <div className="grid gap-3 sm:grid-cols-5">
                  <label className="text-sm font-semibold text-zinc-300">
                    Total
                    <input
                      type="number"
                      min={1}
                      value={totalCases}
                      onChange={e => setTotalCases(e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3 py-2 text-sm text-white"
                    />
                  </label>
                  <label className="text-sm font-semibold text-zinc-300">
                    Passed
                    <input
                      type="number"
                      min={0}
                      value={passedCases}
                      onChange={e => setPassedCases(e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3 py-2 text-sm text-white"
                    />
                  </label>
                  <label className="text-sm font-semibold text-zinc-300">
                    Wrong Top
                    <input
                      type="number"
                      min={0}
                      value={wrongTopPages}
                      onChange={e => setWrongTopPages(e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3 py-2 text-sm text-white"
                    />
                  </label>
                  <label className="text-sm font-semibold text-zinc-300">
                    Extra Pages
                    <input
                      type="number"
                      min={0}
                      value={extraPages}
                      onChange={e => setExtraPages(e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3 py-2 text-sm text-white"
                    />
                  </label>
                  <label className="text-sm font-semibold text-zinc-300">
                    False Refusals
                    <input
                      type="number"
                      min={0}
                      value={falseRefusals}
                      onChange={e => setFalseRefusals(e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3 py-2 text-sm text-white"
                    />
                  </label>
                </div>
                <label className="block text-sm font-semibold text-zinc-300">
                  Audit Reason
                  <input
                    type="text"
                    required
                    value={evalReason}
                    onChange={e => setEvalReason(e.target.value)}
                    className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3.5 py-2.5 text-sm text-white"
                  />
                </label>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <label className="flex items-center gap-2.5 text-sm font-semibold text-zinc-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={evalStepUp}
                      onChange={e => setEvalStepUp(e.target.checked)}
                      className="h-4 w-4 accent-emerald-400"
                    />
                    Confirm MFA (aal2)
                  </label>
                  <button
                    type="submit"
                    disabled={busy}
                    className="rounded-full bg-white hover:bg-zinc-200 px-6 py-2.5 text-sm font-bold text-black disabled:opacity-50 cursor-pointer"
                  >
                    Record Evaluation Run
                  </button>
                </div>
              </form>
            )}

            {canApproveRelease && (
              <form
                onSubmit={handleSubmitApproval}
                className="space-y-4 rounded-xl border border-white/[0.12] bg-[#000000] p-5"
              >
                <h3 className="text-base font-bold text-white">Submit Release Decision (Evaluator · aal2)</h3>
                <div className="grid gap-4 md:grid-cols-2">
                  <label className="text-sm font-semibold text-zinc-300">
                    Decision
                    <select
                      value={approvalDecision}
                      onChange={e => setApprovalDecision(e.target.value as 'approved' | 'rejected')}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3.5 py-2.5 text-sm text-white"
                    >
                      <option value="approved">Approved</option>
                      <option value="rejected">Rejected</option>
                    </select>
                  </label>
                  <label className="text-sm font-semibold text-zinc-300">
                    Evaluation Run ID
                    <input
                      type="text"
                      required={approvalDecision === 'approved'}
                      value={approvalEvalId}
                      onChange={e => setApprovalEvalId(e.target.value)}
                      className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3.5 py-2.5 font-mono text-sm text-white"
                    />
                  </label>
                </div>
                <label className="block text-sm font-semibold text-zinc-300">
                  Review Rationale
                  <input
                    type="text"
                    required
                    value={approvalRationale}
                    onChange={e => setApprovalRationale(e.target.value)}
                    className="mt-1.5 w-full rounded-xl border border-white/[0.16] bg-[#050507] px-3.5 py-2.5 text-sm text-white"
                  />
                </label>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <label className="flex items-center gap-2.5 text-sm font-semibold text-zinc-200 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={approvalStepUp}
                      onChange={e => setApprovalStepUp(e.target.checked)}
                      className="h-4 w-4 accent-emerald-400"
                    />
                    Confirm MFA (aal2)
                  </label>
                  <button
                    type="submit"
                    disabled={busy}
                    className="rounded-full bg-white hover:bg-zinc-200 px-6 py-2.5 text-sm font-bold text-black disabled:opacity-50 cursor-pointer"
                  >
                    Record Release Decision
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
