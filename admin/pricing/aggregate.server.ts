import { Prisma } from "@prisma/client";
import type { CostSummary, ModelPrice, TokenPrices } from "./contracts";
import { emptyCostSummary, tokenCostUsd, voiceCostUsd } from "./estimate.server";

interface CostTotal {
  groupKey: string | null;
}

interface TokenTotal extends CostTotal {
  band: number | null;
  count: bigint;
  inputTokens: bigint | null;
  cachedInputTokens: bigint | null;
  cacheWriteInputTokens: bigint | null;
  outputTokens: bigint | null;
}

interface VoiceTotal extends CostTotal {
  band: number | null;
  count: bigint;
  activeSeconds: number | null;
  pausedSeconds: number | null;
}

function period(price: ModelPrice) {
  return Prisma.sql`u.[model] = ${price.model}
    AND u.[createdAt] >= ${new Date(price.effectiveFrom)}
    ${price.effectiveTo ? Prisma.sql`AND u.[createdAt] < ${new Date(price.effectiveTo)}` : Prisma.empty}`;
}

function validDurationCount(column: Prisma.Sql) {
  return Prisma.sql`${column} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
    AND ${column} = FLOOR(${column})`;
}

/** Price physical receipts by their individual date, model, tier and context band.
 * SQL aggregates token counts and durations before returning the bounded rate groups. */
export async function aggregateReceiptCosts(
  client: Pick<Prisma.TransactionClient, "$queryRaw">,
  prices: readonly ModelPrice[],
  source: (table: Prisma.Sql, kind: "model" | "image" | "voice") => Prisma.Sql,
  group: Prisma.Sql | null,
  seconds: Prisma.Sql = Prisma.sql`u.[usageSeconds]`,
): Promise<Map<string, CostSummary>> {
  const groupKey = group ?? Prisma.sql`NULL`;
  const groupColumns = group ? Prisma.sql`groupKey,` : Prisma.empty;
  const groupProjection = group ? Prisma.sql`groupKey` : Prisma.sql`NULL AS groupKey`;
  const tokenBands: { when: Prisma.Sql; charges: TokenPrices }[] = [];
  const voiceBands: {
    when: Prisma.Sql;
    charges: Extract<ModelPrice, { kind: "voice" }>;
  }[] = [];
  for (const price of prices) {
    if (price.kind === "image") continue;
    if (price.kind === "voice") {
      voiceBands.push({
        when: Prisma.sql`${period(price)}
          ${price.pausedPerMinute === undefined
            ? Prisma.sql`AND COALESCE(u.[usagePausedSeconds], 0) = 0`
            : Prisma.empty}`,
        charges: price,
      });
      continue;
    }
    const tier =
      price.serviceTier === "priority"
        ? Prisma.sql`u.[serviceTier] IN ('priority', 'fast')`
        : Prisma.sql`u.[serviceTier] = ${price.serviceTier}`;
    const when = Prisma.sql`${period(price)} AND ${tier}`;
    if (price.longContext)
      tokenBands.push({
        when: Prisma.sql`${when} AND u.[inputTokens] > ${price.longContext.aboveInputTokens}`,
        charges: price.longContext.prices,
      });
    tokenBands.push({ when, charges: price.prices });
  }
  const tokenBand = tokenBands.length
    ? Prisma.sql`CASE ${Prisma.join(
        tokenBands.map(
          (band, index) => Prisma.sql`WHEN ${band.when} THEN CAST(${index} AS int)`,
        ),
        " ",
      )} ELSE NULL END`
    : Prisma.sql`CAST(NULL AS int)`;
  const voiceBand = voiceBands.length
    ? Prisma.sql`CASE ${Prisma.join(
        voiceBands.map(
          (band, index) => Prisma.sql`WHEN ${band.when} THEN CAST(${index} AS int)`,
        ),
        " ",
      )} ELSE NULL END`
    : Prisma.sql`CAST(NULL AS int)`;
  const validTokens = Prisma.sql`u.[inputTokens] >= 0 AND u.[cachedInputTokens] >= 0
    AND u.[cacheWriteInputTokens] >= 0 AND u.[outputTokens] >= 0
    AND CAST(u.[cachedInputTokens] AS bigint) + u.[cacheWriteInputTokens] <= u.[inputTokens]`;
  const validVoiceUsage = Prisma.sql`${seconds} >= 0
    AND ((u.[usageActiveSeconds] IS NULL AND u.[usagePausedSeconds] IS NULL)
      OR (${validDurationCount(Prisma.sql`u.[usageActiveSeconds]`)}
        AND ${validDurationCount(Prisma.sql`u.[usagePausedSeconds]`)}
        AND u.[usageActiveSeconds] + u.[usagePausedSeconds] = u.[usageSeconds]))`;
  const [model, images, voice] = await Promise.all([
    client.$queryRaw<TokenTotal[]>(Prisma.sql`
      SELECT ${groupProjection}, band, COUNT_BIG(*) AS [count],
        SUM(CAST(inputTokens AS bigint)) AS inputTokens,
        SUM(CAST(cachedInputTokens AS bigint)) AS cachedInputTokens,
        SUM(CAST(cacheWriteInputTokens AS bigint)) AS cacheWriteInputTokens,
        SUM(CAST(outputTokens AS bigint)) AS outputTokens
      FROM (
        SELECT ${groupKey} AS groupKey, u.[inputTokens], u.[cachedInputTokens],
          u.[cacheWriteInputTokens], u.[outputTokens],
          CASE WHEN ${validTokens} THEN ${tokenBand} ELSE NULL END AS band
        ${source(Prisma.sql`[ModelUsage]`, "model")}
      ) AS usageByBand
      GROUP BY ${groupColumns} band`),
    client.$queryRaw<
      (CostTotal & {
        evidence: string | null;
        count: bigint;
        usd: number | null;
      })[]
    >(Prisma.sql`
      SELECT ${groupProjection}, evidence, COUNT_BIG(*) AS [count],
        SUM(CASE WHEN evidence IS NOT NULL THEN costUsd END) AS usd
      FROM (
        SELECT ${groupKey} AS groupKey, u.[costUsd],
          CASE WHEN u.[usageValid] = 1 AND u.[costUsd] >= 0
            AND CONCAT(u.[costEvidence], '|') IN ('reported|', 'estimated|')
            THEN u.[costEvidence] ELSE NULL END AS evidence
        ${source(Prisma.sql`[ImageGenerationAttempt]`, "image")}
      ) AS usageByEvidence
      GROUP BY ${groupColumns} evidence`),
    client.$queryRaw<VoiceTotal[]>(Prisma.sql`
      SELECT ${groupProjection}, band, COUNT_BIG(*) AS [count],
        SUM(activeSeconds) AS activeSeconds,
        SUM(pausedSeconds) AS pausedSeconds
      FROM (
        SELECT ${groupKey} AS groupKey,
          CASE WHEN ${validVoiceUsage} THEN ${voiceBand} ELSE NULL END AS band,
          COALESCE(u.[usageActiveSeconds], ${seconds}) AS activeSeconds,
          u.[usagePausedSeconds] AS pausedSeconds
        ${source(Prisma.sql`[VoiceSession]`, "voice")}
      ) AS usageByBand
      GROUP BY ${groupColumns} band`),
  ]);
  const summaries = new Map<string, CostSummary>();
  function summaryFor(row: CostTotal) {
    const id = row.groupKey ?? "";
    let summary = summaries.get(id);
    if (!summary) {
      summary = emptyCostSummary();
      summaries.set(id, summary);
    }
    return summary;
  }
  for (const row of model) {
    const summary = summaryFor(row);
    const count = Number(row.count);
    const band = row.band === null ? undefined : tokenBands[Number(row.band)];
    const usd = band
      ? tokenCostUsd(
          {
            inputTokens: Number(row.inputTokens),
            cachedInputTokens: Number(row.cachedInputTokens),
            cacheWriteInputTokens: Number(row.cacheWriteInputTokens),
            outputTokens: Number(row.outputTokens),
          },
          band.charges,
        )
      : NaN;
    if (!Number.isFinite(usd)) summary.unpricedModelCalls += count;
    else {
      summary.pricedModelCalls += count;
      summary.modelUsd = (summary.modelUsd ?? 0) + usd;
    }
  }
  for (const row of voice) {
    const summary = summaryFor(row);
    const count = Number(row.count);
    const band = row.band === null ? undefined : voiceBands[Number(row.band)];
    const usd = band
      ? voiceCostUsd(
          Number(row.activeSeconds),
          Number(row.pausedSeconds),
          band.charges,
        )
      : NaN;
    if (!Number.isFinite(usd)) summary.unpricedVoiceSessions += count;
    else {
      summary.pricedVoiceSessions += count;
      summary.voiceUsd = (summary.voiceUsd ?? 0) + usd;
    }
  }
  for (const row of images) {
    const summary = summaryFor(row);
    const count = Number(row.count);
    if (row.evidence === null || !Number.isFinite(row.usd))
      summary.unpricedImageAttempts += count;
    else {
      summary.pricedImageAttempts += count;
      if (row.evidence === "estimated") summary.estimatedImageAttempts += count;
      summary.imageUsd = (summary.imageUsd ?? 0) + Number(row.usd);
    }
  }
  for (const summary of summaries.values())
    if (
      summary.modelUsd !== null ||
      summary.voiceUsd !== null ||
      summary.imageUsd !== null
    )
      summary.totalUsd =
        (summary.modelUsd ?? 0) +
        (summary.voiceUsd ?? 0) +
        (summary.imageUsd ?? 0);
  return summaries;
}
