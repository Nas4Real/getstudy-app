'use client';

import { useState, useCallback } from 'react';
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
}

export function AiStudioGovernanceClient({ actorRole, activeGeneration, revisions }: Props) {
  const router = useRouter();
  const canRecordEval = canRolePerform(actorRole, 'ai.eval.record');
  const canApproveRelease = canRolePerform(actorRole, 'ai.release.approve');

  const [selectedRevisionId, setSelectedRevisionId] = useState<string>(
    () => revisions[0]?.revisionId ?? '',
  );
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
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-labelledby="governance-heading"
      className="space-y-5 rounded-lg border border-zinc-800 bg-zinc-950 p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="governance-heading" className="text-base font-medium text-white">
            Trusted Evaluation Runs &amp; Four-Eyes Release Approvals
          </h2>
          <p className="mt-1 text-xs text-zinc-400">
            Strict separation of duties: only an independent MFA-elevated (aal2) evaluator who did not author or edit
            the draft may attest passing evaluation runs or record release approvals/rejections.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor="governance-rev-select" className="sr-only">
            Select revision
          </label>
          <select
            id="governance-rev-select"
            value={selectedRevisionId}
            onChange={e => setSelectedRevisionId(e.target.value)}
            disabled={busy || revisions.length === 0}
            className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-100"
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
            className="rounded-md border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
          >
            Inspect Governance
          </button>
        </div>
      </div>

      {feedback && (
        <p
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={`rounded-md border px-3 py-2 text-xs ${
            feedback.kind === 'error'
              ? 'border-red-900 bg-red-950/60 text-red-200'
              : 'border-emerald-900 bg-emerald-950/60 text-emerald-200'
          }`}
        >
          {feedback.message}
        </p>
      )}

      {snapshot && (
        <div className="space-y-4">
          <div className="rounded-md border border-zinc-800 bg-black/40 p-3 text-xs text-zinc-300">
            <div className="flex flex-wrap gap-4">
              <span>
                Revision: <strong className="font-mono text-white">v{snapshot.versionNumber}</strong> (draft r
                {snapshot.draftRevision})
              </span>
              <span>
                Status: <strong className="font-mono text-white">{snapshot.status}</strong>
              </span>
              <span>
                Active Generation: <strong className="font-mono text-white">{snapshot.activeGeneration}</strong> (UI:{' '}
                {activeGeneration})
              </span>
              <span>
                Review Current:{' '}
                <strong className={snapshot.reviewCurrent ? 'text-emerald-300' : 'text-amber-300'}>
                  {snapshot.reviewCurrent ? 'YES' : 'NO'}
                </strong>
              </span>
            </div>
            <p className="mt-2 font-mono text-[11px] text-zinc-400 break-all">
              Live Review Binding: {snapshot.liveReviewBinding}
            </p>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                Immutable Evaluation Runs ({snapshot.evaluationRuns.length})
              </h3>
              {snapshot.evaluationRuns.length === 0 ? (
                <p className="mt-2 text-xs text-zinc-500">No evaluation runs recorded for this revision.</p>
              ) : (
                <ul className="mt-2 space-y-2 text-xs">
                  {snapshot.evaluationRuns.map(run => (
                    <li key={run.evaluationRunId} className="rounded border border-zinc-800 bg-black/50 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-zinc-200">
                          {run.corpusId} · {run.scorerVersion}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${
                            run.passed ? 'bg-emerald-950 text-emerald-300' : 'bg-red-950 text-red-300'
                          }`}
                        >
                          {run.passed ? 'PASS' : 'FAIL'}
                        </span>
                      </div>
                      <p className="mt-1 font-mono text-[11px] text-zinc-400">
                        {run.createdAt} · gen {run.baseGeneration} · id {run.evaluationRunId.slice(0, 8)}
                      </p>
                      <p className="mt-1 text-zinc-300">{run.reason}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-400">
                Independent Release Decisions ({snapshot.releaseApprovals.length})
              </h3>
              {snapshot.releaseApprovals.length === 0 ? (
                <p className="mt-2 text-xs text-zinc-500">No approval or rejection decisions recorded yet.</p>
              ) : (
                <ul className="mt-2 space-y-2 text-xs">
                  {snapshot.releaseApprovals.map(item => (
                    <li key={item.approvalId} className="rounded border border-zinc-800 bg-black/50 p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-zinc-200">{item.approverRole}</span>
                        <span
                          className={`rounded px-1.5 py-0.5 font-mono text-[11px] uppercase ${
                            item.decision === 'approved'
                              ? 'bg-emerald-950 text-emerald-300'
                              : 'bg-red-950 text-red-300'
                          }`}
                        >
                          {item.decision}
                        </span>
                      </div>
                      <p className="mt-1 font-mono text-[11px] text-zinc-400">
                        {item.createdAt} · gen {item.baseGeneration}
                      </p>
                      <p className="mt-1 text-zinc-300">{item.rationale}</p>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {canRecordEval && (
            <form
              onSubmit={handleRecordEvaluation}
              className="space-y-3 rounded-md border border-zinc-800 bg-black/40 p-4"
            >
              <h3 className="text-sm font-medium text-white">Record Evaluation Run (Evaluator · aal2)</h3>
              <div className="grid gap-3 md:grid-cols-3">
                <label className="text-xs text-zinc-300">
                  Corpus ID
                  <input
                    type="text"
                    required
                    value={corpusId}
                    onChange={e => setCorpusId(e.target.value)}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-white"
                  />
                </label>
                <label className="text-xs text-zinc-300">
                  Scorer Version
                  <input
                    type="text"
                    required
                    value={scorerVersion}
                    onChange={e => setScorerVersion(e.target.value)}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-white"
                  />
                </label>
                <label className="text-xs text-zinc-300">
                  Outcome
                  <select
                    value={evalPassed ? 'pass' : 'fail'}
                    onChange={e => setEvalPassed(e.target.value === 'pass')}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-white"
                  >
                    <option value="pass">PASS (all strict gates 0 errors)</option>
                    <option value="fail">FAIL (invalidates prior pass)</option>
                  </select>
                </label>
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                <label className="text-xs text-zinc-300">
                  Corpus SHA-256 (64 hex)
                  <input
                    type="text"
                    required
                    value={corpusDigest}
                    onChange={e => setCorpusDigest(e.target.value)}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-xs text-white"
                  />
                </label>
                <label className="text-xs text-zinc-300">
                  Report SHA-256 (64 hex)
                  <input
                    type="text"
                    required
                    value={reportDigest}
                    onChange={e => setReportDigest(e.target.value)}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-xs text-white"
                  />
                </label>
              </div>
              <div className="grid gap-3 sm:grid-cols-5">
                <label className="text-xs text-zinc-300">
                  Total
                  <input
                    type="number"
                    min={1}
                    value={totalCases}
                    onChange={e => setTotalCases(e.target.value)}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-white"
                  />
                </label>
                <label className="text-xs text-zinc-300">
                  Passed
                  <input
                    type="number"
                    min={0}
                    value={passedCases}
                    onChange={e => setPassedCases(e.target.value)}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-white"
                  />
                </label>
                <label className="text-xs text-zinc-300">
                  Wrong Top
                  <input
                    type="number"
                    min={0}
                    value={wrongTopPages}
                    onChange={e => setWrongTopPages(e.target.value)}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-white"
                  />
                </label>
                <label className="text-xs text-zinc-300">
                  Extra Pages
                  <input
                    type="number"
                    min={0}
                    value={extraPages}
                    onChange={e => setExtraPages(e.target.value)}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-white"
                  />
                </label>
                <label className="text-xs text-zinc-300">
                  False Refusals
                  <input
                    type="number"
                    min={0}
                    value={falseRefusals}
                    onChange={e => setFalseRefusals(e.target.value)}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-white"
                  />
                </label>
              </div>
              <label className="block text-xs text-zinc-300">
                Audit Reason
                <input
                  type="text"
                  required
                  value={evalReason}
                  onChange={e => setEvalReason(e.target.value)}
                  className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-white"
                />
              </label>
              <label className="flex items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  checked={evalStepUp}
                  onChange={e => setEvalStepUp(e.target.checked)}
                />
                Confirm MFA step-up (requires live aal2 session)
              </label>
              <button
                type="submit"
                disabled={busy}
                className="rounded-md bg-white px-3 py-1.5 text-xs font-semibold text-black hover:bg-zinc-200 disabled:opacity-50"
              >
                Record Evaluation Run
              </button>
            </form>
          )}

          {canApproveRelease && (
            <form
              onSubmit={handleSubmitApproval}
              className="space-y-3 rounded-md border border-zinc-800 bg-black/40 p-4"
            >
              <h3 className="text-sm font-medium text-white">Submit Independent Release Decision (Evaluator · aal2)</h3>
              <div className="grid gap-3 md:grid-cols-2">
                <label className="text-xs text-zinc-300">
                  Decision
                  <select
                    value={approvalDecision}
                    onChange={e => setApprovalDecision(e.target.value as 'approved' | 'rejected')}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-white"
                  >
                    <option value="approved">Approved (requires matching passing run)</option>
                    <option value="rejected">Rejected (clears publishable attestation)</option>
                  </select>
                </label>
                <label className="text-xs text-zinc-300">
                  Evaluation Run ID
                  <input
                    type="text"
                    required={approvalDecision === 'approved'}
                    value={approvalEvalId}
                    onChange={e => setApprovalEvalId(e.target.value)}
                    className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 font-mono text-xs text-white"
                  />
                </label>
              </div>
              <label className="block text-xs text-zinc-300">
                Review Rationale
                <input
                  type="text"
                  required
                  value={approvalRationale}
                  onChange={e => setApprovalRationale(e.target.value)}
                  className="mt-1 w-full rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-white"
                />
              </label>
              <label className="flex items-center gap-2 text-xs text-zinc-300">
                <input
                  type="checkbox"
                  checked={approvalStepUp}
                  onChange={e => setApprovalStepUp(e.target.checked)}
                />
                Confirm MFA step-up (requires live aal2 session)
              </label>
              <button
                type="submit"
                disabled={busy}
                className="rounded-md bg-white px-3 py-1.5 text-xs font-semibold text-black hover:bg-zinc-200 disabled:opacity-50"
              >
                Record Release Decision
              </button>
            </form>
          )}
        </div>
      )}
    </section>
  );
}
