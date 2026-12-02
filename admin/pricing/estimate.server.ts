import type {
  CostEstimate,
  CostSummary,
  ModelPrice,
  TokenPrices,
} from "./contracts";
import { MODEL_PRICES } from "./rates.server";

interface ModelUsage {
  model: string;
  serviceTier: string | null;
  createdAt: Date | string;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  outputTokens: number | null;
}

interface VoiceUsage {
  model: string | null;
  createdAt: Date | string;
  usageSeconds: number | null;
  usageActiveSeconds?: number | null;
  usagePausedSeconds?: number | null;
}

function unpriced(reason: CostEstimate["reason"]): CostEstimate {
  return { usd: null, rateId: null, reason };
}

function rateFor(
  kind: ModelPrice["kind"],
  model: string | null,
  serviceTier: string | null,
  createdAt: Date | string,
  prices: readonly ModelPrice[],
): ModelPrice | undefined {
  const time = new Date(createdAt).getTime();
  // Fast is the request spelling; Responses currently returns priority.
  const tier = serviceTier === "fast" ? "priority" : serviceTier;
  return prices.find(
    (price) =>
      price.kind === kind &&
      price.model === model &&
      price.serviceTier === tier &&
      Date.parse(price.effectiveFrom) <= time &&
      (price.effectiveTo === null || time < Date.parse(price.effectiveTo)),
  );
}

/** Linear charge calculation, after each request's rate band and counts are validated. */
export function tokenCostUsd(
  counts: {
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    outputTokens: number;
  },
  charges: TokenPrices,
): number {
  return (
    ((counts.inputTokens -
      counts.cachedInputTokens -
      counts.cacheWriteInputTokens) *
      charges.inputPerMillion +
      counts.cachedInputTokens * charges.cachedInputPerMillion +
      counts.cacheWriteInputTokens * charges.cacheWriteInputPerMillion +
      counts.outputTokens * charges.outputPerMillion) /
    1_000_000
  );
}

export function estimateModelUsage(
  usage: ModelUsage,
  prices: readonly ModelPrice[] = MODEL_PRICES,
): CostEstimate {
  const {
    inputTokens: input,
    cachedInputTokens: cached,
    cacheWriteInputTokens: written,
    outputTokens: output,
  } = usage;
  if (input == null || cached == null || written == null || output == null)
    return unpriced("missing_usage");
  if (
    [input, cached, written, output].some(
      (count) => !Number.isSafeInteger(count) || count < 0,
    ) ||
    cached + written > input
  )
    return unpriced("invalid_usage");
  const rate = rateFor(
    "tokens",
    usage.model,
    usage.serviceTier,
    usage.createdAt,
    prices,
  );
  if (!rate || rate.kind !== "tokens") return unpriced("missing_rate");
  const charges =
    rate.longContext && input > rate.longContext.aboveInputTokens
      ? rate.longContext.prices
      : rate.prices;
  // Cache reads/writes are subsets of input. Reasoning is already in output.
  const usd = tokenCostUsd(
    {
      inputTokens: input,
      cachedInputTokens: cached,
      cacheWriteInputTokens: written,
      outputTokens: output,
    },
    charges,
  );
  return Number.isFinite(usd)
    ? { usd, rateId: rate.id, reason: null }
    : unpriced("invalid_usage");
}

/** Price validated billable seconds, without rounding individual connections. */
export function voiceCostUsd(
  activeSeconds: number,
  pausedSeconds: number,
  rate: { perMinute: number; pausedPerMinute?: number },
): number {
  return (
    (activeSeconds * rate.perMinute +
      pausedSeconds * (rate.pausedPerMinute ?? 0)) /
    60
  );
}

export function estimateVoiceUsage(
  usage: VoiceUsage,
  prices: readonly ModelPrice[] = MODEL_PRICES,
): CostEstimate {
  const {
    usageSeconds: seconds,
    usageActiveSeconds: active,
    usagePausedSeconds: paused,
  } = usage;
  if (seconds == null) return unpriced("missing_usage");
  if (!Number.isFinite(seconds) || seconds < 0)
    return unpriced("invalid_usage");
  if (active != null || paused != null) {
    if (active == null || paused == null) return unpriced("missing_usage");
    if (
      !Number.isSafeInteger(active) ||
      active < 0 ||
      !Number.isSafeInteger(paused) ||
      paused < 0 ||
      active + paused !== seconds
    )
      return unpriced("invalid_usage");
  }
  const rate = rateFor("voice", usage.model, null, usage.createdAt, prices);
  if (!rate || rate.kind !== "voice") return unpriced("missing_rate");
  if (paused != null && paused > 0 && rate.pausedPerMinute == null)
    return unpriced("missing_rate");
  // Provider cumulative seconds, not wall-clock duration or rounded-up minutes.
  const usd = voiceCostUsd(active ?? seconds, paused ?? 0, rate);
  return Number.isFinite(usd)
    ? { usd, rateId: rate.id, reason: null }
    : unpriced("invalid_usage");
}

export function emptyCostSummary(): CostSummary {
  return {
    modelUsd: null,
    voiceUsd: null,
    imageUsd: null,
    totalUsd: null,
    pricedModelCalls: 0,
    unpricedModelCalls: 0,
    pricedVoiceSessions: 0,
    unpricedVoiceSessions: 0,
    pricedImageAttempts: 0,
    unpricedImageAttempts: 0,
    estimatedImageAttempts: 0,
  };
}

/** Accumulate unrounded amounts; only presentation rounds currency. */
export function addCost(
  summary: CostSummary,
  kind: "model" | "voice" | "image",
  estimate: CostEstimate,
): void {
  if (estimate.usd === null) {
    if (kind === "model") summary.unpricedModelCalls++;
    else if (kind === "voice") summary.unpricedVoiceSessions++;
    else summary.unpricedImageAttempts++;
    return;
  }
  if (kind === "model") {
    summary.pricedModelCalls++;
    summary.modelUsd = (summary.modelUsd ?? 0) + estimate.usd;
  } else if (kind === "voice") {
    summary.pricedVoiceSessions++;
    summary.voiceUsd = (summary.voiceUsd ?? 0) + estimate.usd;
  } else {
    summary.pricedImageAttempts++;
    summary.imageUsd = (summary.imageUsd ?? 0) + estimate.usd;
    if ("evidence" in estimate && estimate.evidence === "estimated")
      summary.estimatedImageAttempts++;
  }
  summary.totalUsd = (summary.totalUsd ?? 0) + estimate.usd;
}
