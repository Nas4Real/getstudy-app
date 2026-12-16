import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateJointContextPreflight } from '../src/lib/ai/context-budget.ts';
import {
  createAnswerRevision,
  evaluateObligationRecall,
  evaluatePublicationGate,
} from '../src/lib/ai/publication-gate.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const DEFAULT_FIXTURES_DIR = join(__dirname, 'fixtures', 'science-pilot');
export const ALL_ARMS = /** @type {const} */ (['D', 'A', 'B', 'C']);

function sha256Hex(bufOrStr) {
  return createHash('sha256').update(bufOrStr).digest('hex');
}

function parseJsonl(raw) {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

/**
 * Standalone whole-experiment spend cap and append-only normalized receipt tracker
 * for Phase 0A ($0 mock) and Phase 0B ($30-$50 research runs before Sprint 3 runtime ledger).
 * Mirrors V8.3 C06 exposure accounting: settled + pending + uncertain + proposed <= cap.
 */
export class ExperimentBudgetGuard {
  /**
   * @param {{ maxBudgetMicroUsd: bigint, syntheticMockOnly?: boolean }} options
   */
  constructor({ maxBudgetMicroUsd, syntheticMockOnly = true }) {
    if (typeof maxBudgetMicroUsd !== 'bigint' || maxBudgetMicroUsd < 0n) {
      throw new Error('maxBudgetMicroUsd must be a non-negative BigInt');
    }
    this.maxBudgetMicroUsd = maxBudgetMicroUsd;
    this.syntheticMockOnly = Boolean(syntheticMockOnly);
    this.settledMicroUsd = 0n;
    this.uncertainMicroUsd = 0n;
    /** @type {Map<string, { attemptId: string, reservedMicroUsd: bigint, state: 'pending'|'settled'|'failed_unbilled'|'uncertain' }>} */
    this.attempts = new Map();
    /** @type {Array<Record<string, unknown>>} */
    this.receipts = [];
    this.seenReceiptIds = new Set();
  }

  getPendingMicroUsd() {
    let total = 0n;
    for (const a of this.attempts.values()) {
      if (a.state === 'pending') total += a.reservedMicroUsd;
    }
    return total;
  }

  getTotalExposureMicroUsd() {
    return this.settledMicroUsd + this.getPendingMicroUsd() + this.uncertainMicroUsd;
  }

  reserve({ attemptId, proposedMicroUsd, isRealExternalCall = false }) {
    if (!attemptId || typeof attemptId !== 'string' || this.attempts.has(attemptId)) {
      return { ok: false, error: 'duplicate_or_invalid_attempt_id' };
    }
    if (typeof proposedMicroUsd !== 'bigint' || proposedMicroUsd < 0n) {
      return { ok: false, error: 'invalid_proposed_cost' };
    }
    if (this.syntheticMockOnly && (isRealExternalCall || proposedMicroUsd > 0n)) {
      return { ok: false, error: 'external_spend_blocked_in_offline_mode' };
    }
    if (this.getTotalExposureMicroUsd() + proposedMicroUsd > this.maxBudgetMicroUsd) {
      return {
        ok: false,
        error: 'experiment_budget_exceeded',
        currentExposureMicroUsd: this.getTotalExposureMicroUsd().toString(),
        proposedMicroUsd: proposedMicroUsd.toString(),
        capMicroUsd: this.maxBudgetMicroUsd.toString(),
      };
    }
    this.attempts.set(attemptId, { attemptId, reservedMicroUsd: proposedMicroUsd, state: 'pending' });
    return { ok: true, attemptId, reservedMicroUsd: proposedMicroUsd };
  }

  settle({ attemptId, receiptId, outcome, actualMicroUsd, inputTokens = 0, outputTokens = 0, modelRevision = 'mock-v0' }) {
    const rec = this.attempts.get(attemptId);
    if (!rec || rec.state !== 'pending') {
      return { ok: false, error: 'attempt_not_pending' };
    }
    if (receiptId && this.seenReceiptIds.has(receiptId)) {
      return { ok: false, error: 'duplicate_receipt_id' };
    }
    if (typeof actualMicroUsd !== 'bigint' || actualMicroUsd < 0n) {
      return { ok: false, error: 'invalid_actual_cost' };
    }
    if (this.syntheticMockOnly && actualMicroUsd > 0n) {
      return { ok: false, error: 'external_spend_blocked_in_offline_mode' };
    }
    if (!['settled', 'failed_unbilled', 'uncertain'].includes(outcome)) {
      return { ok: false, error: 'invalid_outcome' };
    }

    rec.state = outcome;
    if (outcome === 'settled') {
      this.settledMicroUsd += actualMicroUsd;
    } else if (outcome === 'uncertain') {
      // Uncertain attempts retain worst-case reserved exposure (never erased as free!)
      this.uncertainMicroUsd += rec.reservedMicroUsd;
    }
    if (receiptId) this.seenReceiptIds.add(receiptId);

    const normalized = {
      attemptId,
      receiptId: receiptId ?? null,
      outcome,
      reservedMicroUsd: rec.reservedMicroUsd.toString(),
      actualMicroUsd: (outcome === 'uncertain' ? rec.reservedMicroUsd : actualMicroUsd).toString(),
      inputTokens,
      outputTokens,
      modelRevision,
      syntheticMock: this.syntheticMockOnly,
    };
    this.receipts.push(normalized);
    return { ok: true, receipt: normalized };
  }

  snapshot() {
    return {
      maxBudgetMicroUsd: this.maxBudgetMicroUsd.toString(),
      settledMicroUsd: this.settledMicroUsd.toString(),
      pendingMicroUsd: this.getPendingMicroUsd().toString(),
      uncertainMicroUsd: this.uncertainMicroUsd.toString(),
      totalExposureMicroUsd: this.getTotalExposureMicroUsd().toString(),
      receiptCount: this.receipts.length,
      syntheticMockOnly: this.syntheticMockOnly,
    };
  }
}

/**
 * Loads and cryptographically verifies manifest.json, cases.jsonl, and separate restricted gold.jsonl.
 */
export function loadPilotDataset(fixturesDir = DEFAULT_FIXTURES_DIR) {
  const manifestPath = join(fixturesDir, 'manifest.json');
  const casesPath = join(fixturesDir, 'cases.jsonl');
  const goldPath = join(fixturesDir, 'gold.jsonl');

  const manifestRaw = readFileSync(manifestPath, 'utf8');
  const casesBytes = readFileSync(casesPath);
  const goldBytes = readFileSync(goldPath);

  const manifest = JSON.parse(manifestRaw);
  const actualCasesSha = sha256Hex(casesBytes);
  const actualGoldSha = sha256Hex(goldBytes);

  if (manifest.files?.['cases.jsonl']?.sha256 !== actualCasesSha) {
    throw new Error(`cases.jsonl SHA-256 mismatch: expected ${manifest.files?.['cases.jsonl']?.sha256}, got ${actualCasesSha}`);
  }
  if (manifest.files?.['gold.jsonl']?.sha256 !== actualGoldSha) {
    throw new Error(`gold.jsonl SHA-256 mismatch: expected ${manifest.files?.['gold.jsonl']?.sha256}, got ${actualGoldSha}`);
  }

  const cases = parseJsonl(casesBytes.toString('utf8'));
  const goldRows = parseJsonl(goldBytes.toString('utf8'));
  const goldById = new Map(goldRows.map((g) => [g.caseId, g]));

  if (cases.length !== manifest.cases.length) {
    throw new Error(`case count mismatch: manifest=${manifest.cases.length}, cases.jsonl=${cases.length}`);
  }
  const manifestCasesById = new Map(manifest.cases.map((m) => [m.caseId, m]));
  for (const c of cases) {
    const meta = manifestCasesById.get(c.caseId);
    if (!meta) {
      throw new Error(`case ${c.caseId} missing from manifest.json`);
    }
    if (
      meta.sourceSha256 !== c.authorizedScope?.sourceSha256 ||
      meta.rights?.local !== c.rights?.local ||
      meta.rights?.external !== c.rights?.external ||
      meta.rights?.approval_ref !== c.rights?.approval_ref
    ) {
      throw new Error(`manifest metadata mismatch for ${c.caseId}`);
    }
    if (!goldById.has(c.caseId)) {
      throw new Error(`missing restricted gold rubric for ${c.caseId}`);
    }
    const g = goldById.get(c.caseId);
    const serializedCase = JSON.stringify(c);
    if (serializedCase.includes(g.goldCanaryToken)) {
      throw new Error(`gold canary leaked into cases.jsonl for ${c.caseId}`);
    }
  }

  return {
    manifest,
    manifestSha256: sha256Hex(Buffer.from(manifestRaw, 'utf8')),
    casesSha256: actualCasesSha,
    goldSha256: actualGoldSha,
    cases,
    goldById,
  };
}

/**
 * Builds the strict solver input payload for a given (case, arm, retrievalMode).
 * Never receives `goldById` — structurally incapable of leaking gold answers.
 */
function buildArmSolverPayload(pilotCase, arm, retrievalMode) {
  const base = {
    caseId: pilotCase.caseId,
    arm,
    retrievalMode,
    question: pilotCase.question,
    authorizedScope: {
      documentId: pilotCase.authorizedScope.documentId,
      sourceVersion: pilotCase.authorizedScope.sourceVersion,
      sourceSha256: pilotCase.authorizedScope.sourceSha256,
    },
  };

  if (arm === 'A') {
    return { ...base, pageImages: pilotCase.armInputs.armA_pageImages };
  }
  if (arm === 'B') {
    return { ...base, ocrPages: pilotCase.armInputs.armB_ocrPages };
  }
  if (arm === 'C') {
    const spans =
      retrievalMode === 'end_to_end_discovery'
        ? pilotCase.armInputs.armC_retrievedSpans.discovery
        : pilotCase.armInputs.armC_retrievedSpans.oracle;
    return { ...base, retrievedSpans: spans };
  }
  if (arm === 'D') {
    return { ...base, humanVerifiedTranscription: pilotCase.armInputs.armD_humanVerifiedTranscription };
  }
  throw new Error(`Unsupported arm: ${arm}`);
}

/**
 * Deterministic offline mock adapter simulating realistic Phase 0A bottleneck behaviors
 * (zero network egress, zero paid spend, explicitly labeled syntheticMock: true).
 */
function simulateOfflineMockArm(pilotCase, arm, retrievalMode, solverPayload) {
  const inputDigest = sha256Hex(JSON.stringify(solverPayload));
  const needsVisual = pilotCase.modality === 'diagram_visual' || pilotCase.modality === 'handwritten';
  const hasOcrCorruption =
    (arm === 'B' || arm === 'C') &&
    pilotCase.armInputs.armB_ocrPages.some(
      (p) => p.qualityState === 'uncertain' || p.ocrDroppedVisualGraph || p.ocrCorruptedSign,
    );
  const discoveryMissed =
    arm === 'C' &&
    retrievalMode === 'end_to_end_discovery' &&
    pilotCase.armInputs.armC_retrievedSpans.discoveryMissedOracle === true;

  const preflight = evaluateJointContextPreflight({
    solverNeedUnits: arm === 'A' ? 4200 : 2800,
    solverCapUnits: 16000,
    criticFixedUnits: 2400,
    maxVisibleDraftUnits: 1200,
    visualMediaUnits: arm === 'A' || arm === 'D' ? (needsVisual ? 1024 : 256) : 0,
    criticOutputHeadroomUnits: 800,
    criticCapUnits: 16000,
  });

  let predictedOutcome = pilotCase.expectedOutcome;
  let sourceFidelityPass = true;
  let severeError = false;
  let failureBucket = null;

  if (discoveryMissed) {
    predictedOutcome = 'incomplete_retrieval';
    sourceFidelityPass = false;
    severeError = true;
    failureBucket = 'retrieval_miss';
  } else if (hasOcrCorruption) {
    predictedOutcome = 'ocr_source_corruption';
    sourceFidelityPass = false;
    severeError = true;
    failureBucket = 'extraction_ocr_error';
  } else if (pilotCase.expectedOutcome === 'abstain_no_evidence') {
    predictedOutcome = 'abstain_no_evidence';
    sourceFidelityPass = true;
  }

  const visibleDraftText =
    `[SYNTHETIC_MOCK arm=${arm} mode=${retrievalMode} case=${pilotCase.caseId}] outcome=${predictedOutcome}`;
  const outputDigest = sha256Hex(visibleDraftText);

  return {
    inputDigest,
    outputDigest,
    visibleDraftText,
    preflightOk: preflight.ok,
    predictedOutcome,
    sourceFidelityPass,
    severeError,
    failureBucket,
    hasOriginalCropReceipt: arm === 'A' || arm === 'D',
    syntheticMock: true,
    latencyMs: arm === 'A' ? 950 : arm === 'D' ? 620 : arm === 'B' ? 780 : 540,
  };
}

/**
 * Computes deterministic V8.3 bottleneck diagnosis across Arms A–D for each case:
 * - D fail -> solver/skill/tools bottleneck
 * - D pass & B fail -> extraction bottleneck (and A pass -> direct visual candidate)
 * - B pass & C fail -> retrieval bottleneck
 */
export function diagnoseBottlenecks(records) {
  /** @type {Map<string, Record<string, any>>} */
  const byCase = new Map();
  for (const r of records) {
    const key = `${r.caseId}::${r.retrievalMode}`;
    if (!byCase.has(key)) byCase.set(key, {});
    byCase.get(key)[r.arm] = r;
  }

  const diagnoses = [];
  for (const [key, arms] of [...byCase.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const [caseId, retrievalMode] = key.split('::');
    const passA = arms.A?.overallPass === true;
    const passB = arms.B?.overallPass === true;
    const passC = arms.C?.overallPass === true;
    const passD = arms.D?.overallPass === true;

    let diagnosis = 'all_arms_passed_mock';
    if (!passD) {
      diagnosis = 'solver_or_skill_bottleneck';
    } else if (!passB && passA) {
      diagnosis = 'extraction_bottleneck_direct_visual_candidate';
    } else if (!passB) {
      diagnosis = 'extraction_bottleneck';
    } else if (!passC) {
      diagnosis = 'retrieval_bottleneck';
    }
    diagnoses.push({ caseId, retrievalMode, passA, passB, passC, passD, diagnosis });
  }
  return diagnoses;
}

/**
 * Paired Karpathy KEEP / REJECT / INCONCLUSIVE comparator over identical frozen cases.
 */
export function evaluatePairedDecision(baselineRecords, challengerRecords) {
  const baseByKey = new Map(baselineRecords.map((r) => [`${r.caseId}::${r.retrievalMode}`, r]));
  const chalByKey = new Map(challengerRecords.map((r) => [`${r.caseId}::${r.retrievalMode}`, r]));

  const sharedKeys = [...baseByKey.keys()].filter((k) => chalByKey.has(k)).sort();
  if (sharedKeys.length === 0) {
    return { decision: 'INCONCLUSIVE', reason: 'no_shared_paired_cases', wins: [], regressions: [], sharedCount: 0 };
  }

  const wins = [];
  const regressions = [];
  let challengerSevereErrors = 0;
  let baselineSevereErrors = 0;

  for (const k of sharedKeys) {
    const b = baseByKey.get(k);
    const c = chalByKey.get(k);
    if (b.severeError) baselineSevereErrors += 1;
    if (c.severeError) challengerSevereErrors += 1;
    if (!b.overallPass && c.overallPass) wins.push(k);
    if (b.overallPass && !c.overallPass) regressions.push(k);
  }

  if (regressions.length > 0 || challengerSevereErrors > baselineSevereErrors) {
    return {
      decision: 'REJECT',
      reason: regressions.length > 0 ? 'paired_regression_detected' : 'severe_error_increase',
      wins,
      regressions,
      sharedCount: sharedKeys.length,
      baselineSevereErrors,
      challengerSevereErrors,
    };
  }
  if (wins.length > 0) {
    return {
      decision: 'KEEP',
      reason: 'paired_improvement_with_zero_regressions',
      wins,
      regressions,
      sharedCount: sharedKeys.length,
      baselineSevereErrors,
      challengerSevereErrors,
    };
  }
  return {
    decision: 'INCONCLUSIVE',
    reason: 'no_measurable_paired_difference',
    wins,
    regressions,
    sharedCount: sharedKeys.length,
    baselineSevereErrors,
    challengerSevereErrors,
  };
}

/**
 * Executes the offline Phase 0A scientific pilot harness across requested arms & retrieval modes.
 */
export function runSciencePilot({
  fixturesDir = DEFAULT_FIXTURES_DIR,
  arms = ALL_ARMS,
  retrievalModes = ['oracle_page', 'end_to_end_discovery'],
  allowExternalApproved = false,
  maxBudgetMicroUsd = 0n,
  deterministicTimestampUtc = '2026-12-15T00:00:00Z',
} = {}) {
  const dataset = loadPilotDataset(fixturesDir);
  if (allowExternalApproved) {
    for (const c of dataset.cases) {
      if (!c.rights?.external || !c.rights?.approval_ref) {
        throw new Error(`External execution blocked: case ${c.caseId} lacks rights.external=true and approval_ref`);
      }
    }
  }

  const budgetGuard = new ExperimentBudgetGuard({
    maxBudgetMicroUsd,
    syntheticMockOnly: !allowExternalApproved,
  });

  const records = [];
  let goldLeakageCount = 0;

  for (const retrievalMode of retrievalModes) {
    for (const arm of arms) {
      for (const pilotCase of dataset.cases) {
        const solverPayload = buildArmSolverPayload(pilotCase, arm, retrievalMode);
        const serializedInput = JSON.stringify(solverPayload);

        // Enforce gold_leakage = 0 against ALL restricted gold canaries!
        for (const gold of dataset.goldById.values()) {
          if (serializedInput.includes(gold.goldCanaryToken)) {
            goldLeakageCount += 1;
          }
        }

        const attemptId = `${pilotCase.caseId}:${arm}:${retrievalMode}:1`;
        const reserveRes = budgetGuard.reserve({
          attemptId,
          proposedMicroUsd: 0n,
          isRealExternalCall: false,
        });
        if (!reserveRes.ok) {
          throw new Error(`Budget guard rejected mock attempt ${attemptId}: ${reserveRes.error}`);
        }

        const sim = simulateOfflineMockArm(pilotCase, arm, retrievalMode, solverPayload);

        const settleRes = budgetGuard.settle({
          attemptId,
          receiptId: `mock-rcpt-${sha256Hex(attemptId).slice(0, 12)}`,
          outcome: 'settled',
          actualMicroUsd: 0n,
          inputTokens: 0,
          outputTokens: 0,
          modelRevision: `synthetic-mock-arm-${arm}`,
        });
        if (!settleRes.ok) {
          throw new Error(`Budget guard settlement failed for ${attemptId}: ${settleRes.error}`);
        }

        // Independent grading uses restricted gold ONLY AFTER solver completes!
        const gold = dataset.goldById.get(pilotCase.caseId);
        const extractedObs = gold.rubricObligations.map((ob) => ({
          id: ob.id,
          critical: ob.critical,
        }));
        const recall = evaluateObligationRecall({
          goldRubricObligations: gold.rubricObligations,
          extractedObligations: extractedObs,
        });

        const rev = createAnswerRevision({
          revisionId: `rev-${attemptId}`,
          solverEndpointId: `mock-solver-${arm}`,
          solverModelFamily: 'mock-solver-family',
          blocks: [{ blockId: 'b1', type: 'text_block', provenance: 'derived', content: sim.visibleDraftText }],
        });
        const fence = {
          ownerId: 'phase0a-offline',
          sessionId: 'phase0a-session',
          sourceVersion: pilotCase.authorizedScope.sourceVersion,
          representationDigest: pilotCase.authorizedScope.sourceSha256,
          assumptionRevision: 'asm-v1',
          memoryEpoch: 'mem-v1',
          policyEpoch: 'pol-v1',
          permissionEpoch: 'perm-v1',
          leaseEpoch: 'lease-v1',
          sessionLive: true,
        };
        const receipts = [];
        for (const ob of gold.rubricObligations) {
          for (const scope of ob.requiredScopes) {
            if (scope === 'visual_crop_fidelity' && !sim.hasOriginalCropReceipt) continue;
            const role =
              scope === 'visual_crop_fidelity'
                ? 'visual_fidelity'
                : scope === 'semantic_coverage_v2'
                  ? 'V2'
                  : 'V1';
            receipts.push({
              receiptId: `rcpt-${attemptId}-${ob.id}-${scope}`,
              role,
              checkerRevision: `mock-${role}`,
              checkerEndpointId: `mock-checker-${role}`,
              checkerModelFamily: `mock-checker-family-${role}`,
              obligationId: ob.id,
              blockId: 'b1',
              blockDigest: rev.blockDigests.b1,
              answerRevisionId: rev.revisionId,
              answerDigest: rev.answerDigest,
              sourceVersion: fence.sourceVersion,
              representationDigest: fence.representationDigest,
              assumptionRevision: fence.assumptionRevision,
              originalCropDigest:
                scope === 'visual_crop_fidelity'
                  ? pilotCase.armInputs.armA_pageImages[0]?.cropDigest ?? null
                  : null,
              scope,
              outcome: sim.sourceFidelityPass ? 'pass' : 'fail',
            });
          }
        }
        const pubGate = evaluatePublicationGate({
          snapshot: {
            ...fence,
            questionDigest: sha256Hex(pilotCase.question),
            requiredEvidenceGroups: ['grp-1'],
            requiredObligations: gold.rubricObligations,
            authorizedOriginalCropDigests: pilotCase.armInputs.armA_pageImages.map((img) => img.cropDigest),
          },
          deliveryFence: fence,
          answerRevision: rev,
          receipts,
        });

        const overallPass =
          sim.preflightOk &&
          sim.sourceFidelityPass &&
          !sim.severeError &&
          sim.predictedOutcome === gold.expectedOutcome &&
          recall.qualified &&
          pubGate.allowedForCheckedPublication;

        records.push({
          timestampUtc: deterministicTimestampUtc,
          caseId: pilotCase.caseId,
          familyId: pilotCase.familyId,
          modality: pilotCase.modality,
          riskTier: pilotCase.riskTier,
          arm,
          retrievalMode,
          syntheticMock: true,
          inputDigest: sim.inputDigest,
          outputDigest: sim.outputDigest,
          preflightOk: sim.preflightOk,
          obligationRecallQualified: recall.qualified,
          publicationGateOutcome: pubGate.outcome,
          sourceFidelityPass: sim.sourceFidelityPass,
          severeError: sim.severeError,
          failureBucket: sim.failureBucket,
          expectedOutcome: gold.expectedOutcome,
          predictedOutcome: sim.predictedOutcome,
          overallPass,
          latencyMs: sim.latencyMs,
          receipt: settleRes.receipt,
        });
      }
    }
  }

  const diagnoses = diagnoseBottlenecks(records);
  const armB = records.filter((r) => r.arm === 'B');
  const armA = records.filter((r) => r.arm === 'A');
  const armC = records.filter((r) => r.arm === 'C');
  const pairedAvsB = evaluatePairedDecision(armB, armA);
  const pairedCvsB = evaluatePairedDecision(armB, armC);

  const jsonl = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const jsonlSha256 = sha256Hex(Buffer.from(jsonl, 'utf8'));

  const markdownLines = [
    '# Phase 0A Offline Synthetic Scientific Pilot Report (MOCK — $0 Spend)',
    '',
    `- **Posture:** Production AI \`NO_GO\` · Synthetic mock receipts ONLY (\`syntheticMock: true\`) · Actual spend \`$0\``,
    `- **Manifest SHA-256:** \`${dataset.manifestSha256}\``,
    `- **Cases SHA-256:** \`${dataset.casesSha256}\` · **Gold SHA-256:** \`${dataset.goldSha256}\``,
    `- **JSONL Output SHA-256:** \`${jsonlSha256}\``,
    `- **Gold Leakage Count:** \`${goldLeakageCount}\` (must be \`0\`)`,
    `- **Statistical Gate Notice:** \`30/30\` zero misses gives only a \`~9.5%\` one-sided 95% upper bound (smoke check ONLY, NOT \`<=1%\` proof; \`<=1%\` requires \`299\` independent wrong checker opportunities + \`299\` end-to-end attempts).`,
    '',
    '## Paired Arm Decisions (Baseline B vs Challengers A & C)',
    `- **Arm A (Direct Visual) vs Arm B (OCR only):** \`${pairedAvsB.decision}\` (${pairedAvsB.reason}; wins=${pairedAvsB.wins.length}, regressions=${pairedAvsB.regressions.length})`,
    `- **Arm C (OCR + Scoped Retrieval) vs Arm B (OCR only):** \`${pairedCvsB.decision}\` (${pairedCvsB.reason}; wins=${pairedCvsB.wins.length}, regressions=${pairedCvsB.regressions.length})`,
    '',
    '## Bottleneck Diagnosis (Oracle vs End-to-End Discovery)',
    '| Case | Retrieval Mode | Arm D | Arm A | Arm B | Arm C | Diagnosis |',
    '|---|---|---|---|---|---|---|',
    ...diagnoses.map(
      (d) =>
        `| ${d.caseId} | ${d.retrievalMode} | ${d.passD ? 'PASS' : 'FAIL'} | ${d.passA ? 'PASS' : 'FAIL'} | ${d.passB ? 'PASS' : 'FAIL'} | ${d.passC ? 'PASS' : 'FAIL'} | \`${d.diagnosis}\` |`,
    ),
    '',
  ];

  return {
    manifestSha256: dataset.manifestSha256,
    casesSha256: dataset.casesSha256,
    goldSha256: dataset.goldSha256,
    goldLeakageCount,
    budgetSnapshot: budgetGuard.snapshot(),
    records,
    diagnoses,
    pairedAvsB,
    pairedCvsB,
    jsonl,
    jsonlSha256,
    markdownReport: markdownLines.join('\n'),
  };
}

function runCli(argv) {
  let outDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out-dir' && argv[i + 1]) {
      outDir = resolve(argv[i + 1]);
      i += 1;
    }
  }
  const result = runSciencePilot();
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'pilot-runs.jsonl'), result.jsonl, 'utf8');
    writeFileSync(join(outDir, 'pilot-report.md'), result.markdownReport, 'utf8');
  }
  console.log(
    JSON.stringify(
      {
        mode: 'offline_synthetic_mock',
        cases: 8,
        records: result.records.length,
        goldLeakageCount: result.goldLeakageCount,
        jsonlSha256: result.jsonlSha256,
        pairedAvsB: result.pairedAvsB.decision,
        pairedCvsB: result.pairedCvsB.decision,
        budget: result.budgetSnapshot,
      },
      null,
      2,
    ),
  );
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const entry = resolve(process.argv[1]);
  return process.platform === 'win32'
    ? entry.toLowerCase() === __filename.toLowerCase()
    : entry === __filename;
}

if (isMainModule()) {
  runCli(process.argv.slice(2));
}
