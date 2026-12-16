/**
 * GetStudy AI V8.3 — Shared Pure BigInt/Decimal Pricing Engine & Complete-Plan Draft Cost Preview
 * (Sprint 4 T4.4 — F70, F71, F72, C09).
 *
 * ZERO floating-point monetary arithmetic! All monetary calculations use exact BigInt
 * fixed-point scaling (`SCALE = 10^12` pico-USD per USD, preserving exact rational sums
 * down to 12 decimal places across Windows & Linux).
 *
 * Capabilities:
 *   1. Exact reproduction of all 8 V8.3 §11.2 / `economics_results.json` modeled scenarios
 *      including all 42,718.05 post-repair rechecks and visual media stages.
 *   2. Non-additive complete-plan diffing (`C09`): recomputes unique billable leaf unions
 *      for baseline vs candidate plans instead of summing overlapping single-feature savings.
 *   3. Separate provider credit-funding fee breakdown (5.5% = 550 bps / 8% = 800 bps)
 *      kept explicitly distinct from metered usage cost.
 *   4. Separate denominator accounting (offered / admitted / completed / correctOnTime /
 *      excerptFallback) and monotonic async request-generation guard for Studio analytics.
 */

const PICO_PER_USD = 1_000_000_000_000n; // 10^12 pico-USD = $1.00

/**
 * Parses an exact decimal string (e.g. "0.135", "2647.79819125", ".00456") into BigInt
 * scaled by `10^decimals`. Fails closed on NaN, Infinity, scientific notation, or invalid chars.
 */
export function parseExactDecimalToBigInt(raw: string, decimals = 12): bigint {
  const s = raw.trim();
  if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) {
    throw new Error(`Invalid decimal string: ${raw}`);
  }
  const neg = s.startsWith('-');
  const unsigned = neg ? s.slice(1) : s;
  const [intPart = '0', fracPart = ''] = unsigned.split('.');
  if (fracPart.length > decimals) {
    throw new Error(`Decimal precision exceeds ${decimals} places: ${raw}`);
  }
  const paddedFrac = fracPart.padEnd(decimals, '0');
  const combined = BigInt((intPart || '0') + paddedFrac);
  return neg ? -combined : combined;
}

/**
 * Formats a scaled BigInt (`10^decimals` per unit) to an exact fixed-width decimal string.
 */
export function formatExactBigIntDecimal(value: bigint, decimals = 12, displayPlaces = 8): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const intPart = abs / scale;
  const fracFull = (abs % scale).toString().padStart(decimals, '0');
  const frac = displayPlaces <= decimals ? fracFull.slice(0, displayPlaces) : fracFull.padEnd(displayPlaces, '0');
  return `${neg ? '-' : ''}${intPart.toString()}.${frac}`;
}

export type EconomicsModelKey = 'qwen' | 'ds' | 'hydrogen' | 'neon' | 'astra' | 'opus' | null;

// Rates in pico-USD per 1M tokens (exact V8.3 §11.2 / economics.py nominal rates)
const MODEL_RATES_PER_M_PICO: Readonly<Record<Exclude<EconomicsModelKey, null>, readonly [bigint, bigint]>> = {
  qwen: [parseExactDecimalToBigInt('0.05'), parseExactDecimalToBigInt('0.36')],
  ds: [parseExactDecimalToBigInt('0.15'), parseExactDecimalToBigInt('0.75')],
  hydrogen: [parseExactDecimalToBigInt('1.5'), parseExactDecimalToBigInt('7.5')],
  neon: [parseExactDecimalToBigInt('3'), parseExactDecimalToBigInt('15')],
  astra: [parseExactDecimalToBigInt('8'), parseExactDecimalToBigInt('40')],
  opus: [parseExactDecimalToBigInt('4'), parseExactDecimalToBigInt('20')],
};

// Cached read multiplier in basis-10000 (e.g. 0.10 -> 1000n / 10000n)
const CACHE_READ_MULT_10000: Readonly<Partial<Record<Exclude<EconomicsModelKey, null>, bigint>>> = {
  ds: 1000n, // 0.10
  hydrogen: 2500n, // 0.25
  neon: 2500n, // 0.25
  astra: 5000n, // 0.50
};

interface CohortSpec {
  readonly label: string;
  readonly n: bigint;
  readonly m: bigint;
  readonly p: bigint;
  // Mix percentages scaled by 10 (e.g. 5.5% -> 55n out of 1000n)
  readonly mixPer1000: readonly [bigint, bigint, bigint, bigint, bigint, bigint];
  // Cache hit rate scaled by 100 (e.g. 0.50 -> 50n out of 100n)
  readonly cacheHitPer100: bigint;
}

const V83_COHORTS: readonly CohortSpec[] = [
  { label: 'organizer', n: 200n, m: 200n, p: 20n, mixPer1000: [350n, 400n, 200n, 40n, 10n, 0n], cacheHitPer100: 10n },
  { label: 'regular', n: 550n, m: 600n, p: 50n, mixPer1000: [100n, 100n, 550n, 190n, 55n, 5n], cacheHitPer100: 50n },
  { label: 'intensive', n: 200n, m: 2000n, p: 200n, mixPer1000: [100n, 100n, 450n, 200n, 145n, 5n], cacheHitPer100: 65n },
  { label: 'exam_power', n: 30n, m: 5000n, p: 600n, mixPer1000: [20n, 30n, 300n, 300n, 330n, 20n], cacheHitPer100: 40n },
  { label: 'upload_heavy', n: 20n, m: 100n, p: 1000n, mixPer1000: [100n, 50n, 300n, 400n, 140n, 10n], cacheHitPer100: 5n },
];

/**
 * Exact per-call cost in pico-USD (10^-12 USD):
 *   cost = (inTokens * p * (1 - h*(1 - read)) + outTokens * q) / 1,000,000
 * Using exact integer division (verified exact divisibility on all V8.3 token profiles!).
 */
function callCostPicoUsd(
  model: EconomicsModelKey,
  inTokens: bigint,
  outTokens: bigint,
  cacheHitPer100: bigint,
): bigint {
  if (model === null) return 0n;
  const [pPerM, qPerM] = MODEL_RATES_PER_M_PICO[model];
  const readPer10000 = CACHE_READ_MULT_10000[model] ?? 10000n;
  // effInFactor scaled by 1,000,000: 1_000_000 - cacheHitPer100 * (10000 - readPer10000)
  const effInFactor = 1_000_000n - cacheHitPer100 * (10000n - readPer10000);
  // inCostPico = inTokens * pPerM * effInFactor / (1_000_000 * 1_000_000)
  const inNumerator = inTokens * pPerM * effInFactor;
  const inCostPico = inNumerator / 1_000_000_000_000n;
  const outCostPico = (outTokens * qPerM) / 1_000_000n;
  return inCostPico + outCostPico;
}

export interface EconomicsScenarioInput {
  readonly name: string;
  readonly models: readonly [
    EconomicsModelKey,
    EconomicsModelKey,
    EconomicsModelKey,
    EconomicsModelKey,
    EconomicsModelKey,
    EconomicsModelKey,
  ];
  readonly critic?: Exclude<EconomicsModelKey, null>;
  readonly standardOutTokens?: number;
  /** Repair rate in basis-1000 (e.g. 135 = 0.135, 0 = 0). */
  readonly repairRatePer1000?: number;
  readonly recheck?: boolean;
  /** Media share in basis-100 (e.g. 50 = 0.50). */
  readonly mediaSharePer100?: number;
  /** Media fee in exact decimal USD string (e.g. "0.006"). */
  readonly mediaFeeUsd?: string;
  readonly premium?: boolean;
  readonly cacheAllowed?: boolean;
}

export interface EconomicsScenarioResult {
  readonly name: string;
  readonly totalPicoUsd: bigint;
  readonly totalUsdFormatted: string;
  readonly perUserPicoUsd: bigint;
  readonly totalMessages: bigint;
  readonly totalPages: bigint;
  readonly criticCountPer100: bigint; // scaled by 100 for exact fractional counts (e.g. 40612000n = 406120.00)
  readonly repairCountPer100: bigint; // 4271805n = 42718.05
  readonly recheckCountPer100: bigint; // 4271805n = 42718.05
  readonly costsPicoUsd: Readonly<Record<string, bigint>>;
}

/**
 * Exact BigInt reproduction of V8.3 §11.2 / `economics.py` scenario model.
 */
export function computeV83EconomicsScenario(input: EconomicsScenarioInput): EconomicsScenarioResult {
  const critic = input.critic ?? 'qwen';
  const standardOut = BigInt(input.standardOutTokens ?? 1800);
  const repairPer1000 = BigInt(input.repairRatePer1000 ?? 135);
  const recheck = input.recheck ?? true;
  const mediaSharePer100 = BigInt(input.mediaSharePer100 ?? 0);
  const mediaFeePico = parseExactDecimalToBigInt(input.mediaFeeUsd ?? '0');
  const premium = input.premium ?? false;
  const cacheAllowed = input.cacheAllowed ?? true;

  const tokens: readonly (readonly [bigint, bigint])[] = [
    [0n, 0n],
    [1600n, 200n],
    [3000n, 700n],
    [6000n, standardOut],
    [10000n, 4000n],
    [20000n, 6000n],
  ];

  const ingUnitPico = parseExactDecimalToBigInt(premium ? '0.005106' : '0.00456');
  const retUnitPico = parseExactDecimalToBigInt(premium ? '0.0001002' : '0.00004');
  const visUnitPico = parseExactDecimalToBigInt('0.006');
  const repairUnitPico = callCostPicoUsd(input.models[3], 6000n, 1500n, 0n);
  const criticUnitPico = callCostPicoUsd(critic, 6000n, 700n, 0n);
  const compactUnitPico = callCostPicoUsd('ds', 4000n, 300n, 0n);
  const v3UnitPico = callCostPicoUsd('opus', 10000n, 1000n, 0n);

  const costs: Record<string, bigint> = {
    generation: 0n,
    ingestion: 0n,
    retrieval: 0n,
    repair: 0n,
    critic: 0n,
    recheck: 0n,
    visual: 0n,
    critic_media: 0n,
    compaction: 0n,
    v3: 0n,
  };

  let totalMessages = 0n;
  let totalPages = 0n;
  let criticCountPer100 = 0n;
  let repairCountPer100 = 0n;
  let recheckCountPer100 = 0n;

  for (const c of V83_COHORTS) {
    const nm = c.n * c.m;
    const np = c.n * c.p;
    totalMessages += nm;
    totalPages += np;
    const h = cacheAllowed ? c.cacheHitPer100 : 0n;

    // Exact integer counts (nm * mixPer1000 / 1000 — every cohort has nm divisible by 1000!)
    const counts = c.mixPer1000.map((w) => (nm * w) / 1000n);
    const [, , f, st, deep, x] = counts;
    const sd = st + deep;
    const sdex = sd + x;

    // Generation
    for (let i = 0; i < 6; i += 1) {
      costs.generation += counts[i] * callCostPicoUsd(input.models[i], tokens[i][0], tokens[i][1], h);
    }
    costs.ingestion += np * ingUnitPico;
    costs.retrieval += nm * retUnitPico;

    // Repair count scaled by 1000: sd * repairPer1000
    const repairPer1000Count = sd * repairPer1000;
    const recheckPer1000Count = recheck ? repairPer1000Count : 0n;
    // Critic count scaled by 10: sdex * 10 + f * 2 -> scaled by 1000: sdex * 1000 + f * 200
    const criticPer1000Count = sdex * 1000n + f * 200n;
    // Visual count scaled by 10: sdex * 1 -> /10
    const visualPer10Count = sdex;
    // Compaction count: (f + sdex) / 20
    const compactPer20Count = f + sdex;
    // V3 count: sd * 5 / 100
    const v3Per100Count = premium ? sd * 5n : 0n;

    costs.repair += (repairPer1000Count * repairUnitPico) / 1000n;
    costs.critic += (criticPer1000Count * criticUnitPico) / 1000n;
    costs.recheck += (recheckPer1000Count * criticUnitPico) / 1000n;
    costs.visual += (visualPer10Count * visUnitPico) / 10n;
    costs.critic_media += ((criticPer1000Count + recheckPer1000Count) * mediaSharePer100 * mediaFeePico) / 100_000n;
    costs.compaction += (compactPer20Count * compactUnitPico) / 20n;
    costs.v3 += (v3Per100Count * v3UnitPico) / 100n;

    criticCountPer100 += criticPer1000Count / 10n;
    repairCountPer100 += repairPer1000Count / 10n;
    recheckCountPer100 += recheckPer1000Count / 10n;
  }

  const totalPicoUsd = Object.values(costs).reduce((acc, v) => acc + v, 0n);
  return {
    name: input.name,
    totalPicoUsd,
    totalUsdFormatted: formatExactBigIntDecimal(totalPicoUsd, 12, 8),
    perUserPicoUsd: totalPicoUsd / 1000n,
    totalMessages,
    totalPages,
    criticCountPer100,
    repairCountPer100,
    recheckCountPer100,
    costsPicoUsd: Object.freeze(costs),
  };
}

export function runAllV83ReferenceEconomicsScenarios(): readonly EconomicsScenarioResult[] {
  const A: EconomicsScenarioInput['models'] = [null, 'qwen', 'ds', 'ds', 'ds', 'hydrogen'];
  const B: EconomicsScenarioInput['models'] = [null, 'qwen', 'qwen', 'qwen', 'qwen', 'hydrogen'];
  const Pm: EconomicsScenarioInput['models'] = [null, 'qwen', 'hydrogen', 'hydrogen', 'neon', 'astra'];
  return [
    computeV83EconomicsScenario({ name: 'V8.2 historical expanded A', models: A, recheck: false }),
    computeV83EconomicsScenario({ name: 'Rechecks only', models: A, recheck: true }),
    computeV83EconomicsScenario({ name: 'Rechecks and 2000 standard billed output', models: A, standardOutTokens: 2000 }),
    computeV83EconomicsScenario({
      name: 'DS checker price sensitivity only (NOT a valid same-solver critic plan)',
      models: A,
      critic: 'ds',
      standardOutTokens: 2000,
    }),
    computeV83EconomicsScenario({
      name: 'Updated A + 50% initial and repair critic media at .006',
      models: A,
      standardOutTokens: 2000,
      mediaSharePer100: 50,
      mediaFeeUsd: '0.006',
    }),
    computeV83EconomicsScenario({
      name: 'Qwen routine/standard/deep and DS critic hypothesis, no assumed Qwen discount',
      models: B,
      critic: 'ds',
      standardOutTokens: 2000,
    }),
    computeV83EconomicsScenario({
      name: 'Historical full-P reference, no repair or recheck modeled',
      models: Pm,
      repairRatePer1000: 0,
      recheck: false,
      premium: true,
    }),
    computeV83EconomicsScenario({
      name: 'Full-P 2000 standard billed output; no assumed repairs',
      models: Pm,
      standardOutTokens: 2000,
      repairRatePer1000: 0,
      recheck: true,
      premium: true,
    }),
  ];
}

// ============================================================================
// Non-Additive Complete-Plan Cost Preview (V8.3 C09 / F70–F72)
// ============================================================================

export interface BillablePlanLeaf {
  readonly leafId: string;
  readonly stageKind: 'solver' | 'critic_v2' | 'visual_crop' | 'recheck_v2' | 'rerank' | 'embedding' | 'v3';
  readonly microUsd: bigint;
  /** All required flags that must be active for this leaf to execute. */
  readonly activeWhenAllFlags: readonly string[];
}

export interface CompletePlanCostResult {
  readonly activeLeafIds: readonly string[];
  readonly totalMicroUsd: bigint;
}

/**
 * Recomputes unique billable leaf union for a complete active flag set.
 * Deduplicates by `leafId` so overlapping feature toggles are NEVER double-counted!
 */
export function evaluateCompletePlanCost(
  leaves: readonly BillablePlanLeaf[],
  activeFlags: Readonly<Record<string, boolean>>,
): CompletePlanCostResult {
  const seen = new Set<string>();
  const activeLeafIds: string[] = [];
  let totalMicroUsd = 0n;

  for (const leaf of leaves) {
    if (seen.has(leaf.leafId)) continue;
    if (leaf.microUsd < 0n) {
      throw new Error(`Negative leaf cost forbidden: ${leaf.leafId}`);
    }
    const enabled = leaf.activeWhenAllFlags.every((flag) => activeFlags[flag] === true);
    if (!enabled) continue;
    seen.add(leaf.leafId);
    activeLeafIds.push(leaf.leafId);
    totalMicroUsd += leaf.microUsd;
  }

  return { activeLeafIds, totalMicroUsd };
}

export interface CompletePlanDiffResult {
  readonly baselineMicroUsd: bigint;
  readonly candidateMicroUsd: bigint;
  readonly deltaMicroUsd: bigint;
  readonly savingsMicroUsd: bigint;
  readonly addedLeafIds: readonly string[];
  readonly removedLeafIds: readonly string[];
  readonly readOnlyPreview: true;
}

export function computeCompletePlanDiff(
  leaves: readonly BillablePlanLeaf[],
  baselineFlags: Readonly<Record<string, boolean>>,
  candidateFlags: Readonly<Record<string, boolean>>,
): CompletePlanDiffResult {
  const base = evaluateCompletePlanCost(leaves, baselineFlags);
  const cand = evaluateCompletePlanCost(leaves, candidateFlags);
  const baseSet = new Set(base.activeLeafIds);
  const candSet = new Set(cand.activeLeafIds);
  const deltaMicroUsd = cand.totalMicroUsd - base.totalMicroUsd;

  return {
    baselineMicroUsd: base.totalMicroUsd,
    candidateMicroUsd: cand.totalMicroUsd,
    deltaMicroUsd,
    savingsMicroUsd: base.totalMicroUsd - cand.totalMicroUsd,
    addedLeafIds: cand.activeLeafIds.filter((id) => !baseSet.has(id)),
    removedLeafIds: base.activeLeafIds.filter((id) => !candSet.has(id)),
    readOnlyPreview: true,
  };
}

/**
 * Keeps provider credit-funding fees (e.g. OpenRouter 5.5% = 550 bps or 8% = 800 bps)
 * strictly separate from metered usage spend using exact BigInt ceiling math.
 */
export function computeProviderFundingBreakdown(
  usageMicroUsd: bigint,
  fundingFeeBps: 550 | 800 | number,
): {
  readonly usageMicroUsd: bigint;
  readonly fundingFeeBps: number;
  readonly fundingFeeMicroUsd: bigint;
  readonly totalCashOutflowMicroUsd: bigint;
} {
  if (usageMicroUsd < 0n || !Number.isSafeInteger(fundingFeeBps) || fundingFeeBps < 0 || fundingFeeBps > 5000) {
    throw new Error('Invalid usageMicroUsd or fundingFeeBps');
  }
  const bps = BigInt(fundingFeeBps);
  const fundingFeeMicroUsd = usageMicroUsd === 0n || bps === 0n ? 0n : (usageMicroUsd * bps + 9999n) / 10000n;
  return {
    usageMicroUsd,
    fundingFeeBps,
    fundingFeeMicroUsd,
    totalCashOutflowMicroUsd: usageMicroUsd + fundingFeeMicroUsd,
  };
}

/**
 * Keeps offered / admitted / completed / correctOnTime / excerptFallback denominators
 * explicitly separated (V8.3 F72).
 */
export interface DenominatorMetricsInput {
  readonly offered: number;
  readonly admitted: number;
  readonly completed: number;
  readonly correctOnTime: number;
  readonly excerptFallback: number;
}

export interface DenominatorMetricsSummary extends DenominatorMetricsInput {
  readonly admissionRateBps: number;
  readonly completionRateBps: number;
  readonly correctOnTimeOfOfferedBps: number;
  readonly excerptFallbackSeparate: true;
}

export function buildDenominatorSummary(m: DenominatorMetricsInput): DenominatorMetricsSummary {
  const safeRateBps = (num: number, den: number) => (den <= 0 ? 0 : Math.floor((num * 10000) / den));
  return {
    ...m,
    admissionRateBps: safeRateBps(m.admitted, m.offered),
    completionRateBps: safeRateBps(m.completed, m.admitted),
    correctOnTimeOfOfferedBps: safeRateBps(m.correctOnTime, m.offered),
    excerptFallbackSeparate: true,
  };
}

/**
 * Monotonic request-generation guard for Studio analytics period/account switches
 * so stale in-flight responses (e.g., slow November fetch arriving after December switch)
 * are cleanly ignored.
 */
export function createAnalyticsRequestGuard() {
  let latestGeneration = 0;
  return {
    beginRequest(): number {
      latestGeneration += 1;
      return latestGeneration;
    },
    isCurrent(generation: number): boolean {
      return generation === latestGeneration;
    },
    getCurrentGeneration(): number {
      return latestGeneration;
    },
  };
}

export const PICO_USD_SCALE = PICO_PER_USD;
