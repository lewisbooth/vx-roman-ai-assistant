import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import type { CostSummary, ModelPrice, TokenPrices } from "../pricing/contracts";
import {
  emptyCostSummary,
  tokenCostUsd,
  voiceCostUsd,
} from "../pricing/estimate.server";
import { MODEL_PRICES } from "../pricing/rates.server";

interface CostTotal {
  groupKey: string | null;
}

interface TokenTotal extends CostTotal {
  band: bigint | null;
  count: bigint;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  outputTokens: number | null;
}

interface VoiceTotal extends CostTotal {
  band: bigint | null;
  count: bigint;
  activeSeconds: number | null;
  pausedSeconds: number | null;
}

function period(price: ModelPrice) {
  return Prisma.sql`u."model" = ${price.model}
    AND u."createdAt" >= ${new Date(price.effectiveFrom)}
    ${price.effectiveTo ? Prisma.sql`AND u."createdAt" < ${new Date(price.effectiveTo)}` : Prisma.empty}`;
}

function validCount(column: Prisma.Sql) {
  return Prisma.sql`typeof(${column}) IN ('integer', 'real')
    AND ${column} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
    AND ${column} = CAST(${column} AS INTEGER)`;
}

function validSeconds(column: Prisma.Sql) {
  return Prisma.sql`typeof(${column}) IN ('integer', 'real')
    AND ${column} BETWEEN 0 AND ${Number.MAX_VALUE}`;
}

/** One row per configured price/context band, plus one unpriced group.
 * Individual usage and provider payloads never leave SQLite for an overview. */
export async function getShopCostSummary(
  shop: string,
  prices: readonly ModelPrice[] = MODEL_PRICES,
) {
  return (await costSummaries(shop, prices)).get("") ?? emptyCostSummary();
}

/** Only the requested merchant page's accounting groups leave SQLite. */
export async function getConversationCostSummaries(
  shop: string,
  conversationIds: readonly string[],
  prices: readonly ModelPrice[] = MODEL_PRICES,
): Promise<Map<string, CostSummary>> {
  if (!conversationIds.length) return new Map();
  return costSummaries(shop, prices, { kind: "conversations", conversationIds });
}

/** The UTC day of each physical request or session, with the same pricing as
 * lifetime and conversation totals. End is exclusive. */
export async function getDailyCostSummaries(
  shop: string,
  from: Date,
  toExclusive: Date,
  prices: readonly ModelPrice[] = MODEL_PRICES,
): Promise<Map<string, CostSummary>> {
  return costSummaries(shop, prices, { kind: "days", from, toExclusive });
}

type CostScope =
  | { kind: "conversations"; conversationIds: readonly string[] }
  | { kind: "days"; from: Date; toExclusive: Date };

async function costSummaries(
  shop: string,
  prices: readonly ModelPrice[],
  grouping?: CostScope,
): Promise<Map<string, CostSummary>> {
  const groupKey =
    grouping?.kind === "conversations"
      ? Prisma.sql`c."id"`
      : grouping?.kind === "days"
        ? Prisma.sql`date(u."createdAt" / 1000.0, 'unixepoch')`
        : Prisma.sql`NULL`;
  const scope = Prisma.sql`c."shop" = ${shop}
    ${grouping?.kind === "conversations" ? Prisma.sql`AND c."id" IN (${Prisma.join(grouping.conversationIds)})` : Prisma.empty}
    ${grouping?.kind === "days" ? Prisma.sql`AND u."createdAt" >= ${grouping.from} AND u."createdAt" < ${grouping.toExclusive}` : Prisma.empty}`;
  const costGroup = grouping ? Prisma.sql`groupKey,` : Prisma.empty;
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
            ? Prisma.sql`AND COALESCE(u."usagePausedSeconds", 0) = 0`
            : Prisma.empty}`,
        charges: price,
      });
      continue;
    }
    const tier =
      price.serviceTier === "priority"
        ? Prisma.sql`u."serviceTier" IN ('priority', 'fast')`
        : Prisma.sql`u."serviceTier" = ${price.serviceTier}`;
    const when = Prisma.sql`${period(price)} AND ${tier}`;
    if (price.longContext)
      tokenBands.push({
        when: Prisma.sql`${when} AND u."inputTokens" > ${price.longContext.aboveInputTokens}`,
        charges: price.longContext.prices,
      });
    tokenBands.push({ when, charges: price.prices });
  }
  const tokenBand = tokenBands.length
    ? Prisma.sql`CASE ${Prisma.join(
        tokenBands.map(
          (band, index) => Prisma.sql`WHEN ${band.when} THEN ${index}`,
        ),
        " ",
      )} ELSE NULL END`
    : Prisma.sql`NULL`;
  const voiceBand = voiceBands.length
    ? Prisma.sql`CASE ${Prisma.join(
        voiceBands.map(
          (band, index) => Prisma.sql`WHEN ${band.when} THEN ${index}`,
        ),
        " ",
      )} ELSE NULL END`
    : Prisma.sql`NULL`;
  const validTokens = Prisma.sql`${validCount(Prisma.sql`u."inputTokens"`)}
    AND ${validCount(Prisma.sql`u."cachedInputTokens"`)}
    AND ${validCount(Prisma.sql`u."cacheWriteInputTokens"`)}
    AND ${validCount(Prisma.sql`u."outputTokens"`)}
    AND u."cachedInputTokens" + u."cacheWriteInputTokens" <= u."inputTokens"`;
  const validVoiceUsage = Prisma.sql`${validSeconds(Prisma.sql`u."usageSeconds"`)}
    AND ((u."usageActiveSeconds" IS NULL AND u."usagePausedSeconds" IS NULL)
      OR (${validCount(Prisma.sql`u."usageActiveSeconds"`)}
        AND ${validCount(Prisma.sql`u."usagePausedSeconds"`)}
        AND u."usageActiveSeconds" + u."usagePausedSeconds" = u."usageSeconds"))`;
  // Separate read statements do not hold the connection in an interactive
  // transaction while rows are transferred and priced in JavaScript.
  const [model, images, voice] = await Promise.all([
    prisma.$queryRaw<TokenTotal[]>(Prisma.sql`
      SELECT ${groupKey} AS groupKey,
        CASE WHEN ${validTokens} THEN ${tokenBand} ELSE NULL END AS band,
        COUNT(*) AS count,
        TOTAL(u."inputTokens") AS inputTokens,
        TOTAL(u."cachedInputTokens") AS cachedInputTokens,
        TOTAL(u."cacheWriteInputTokens") AS cacheWriteInputTokens,
        TOTAL(u."outputTokens") AS outputTokens
      FROM "Conversation" c JOIN "ModelUsage" u ON u."conversationId" = c."id"
      WHERE ${scope}
      GROUP BY ${costGroup} band`),
    prisma.$queryRaw<
      (CostTotal & {
        evidence: string | null;
        count: bigint;
        usd: number | null;
      })[]
    >(Prisma.sql`
      SELECT ${groupKey} AS groupKey,
        CASE WHEN u."usageValid" = 1
        AND typeof(u."costUsd") IN ('integer', 'real')
        AND u."costUsd" BETWEEN 0 AND ${Number.MAX_VALUE}
        AND u."costEvidence" IN ('reported', 'estimated')
        THEN u."costEvidence" ELSE NULL END AS evidence,
        COUNT(*) AS count, TOTAL(u."costUsd") AS usd
      FROM "Conversation" c JOIN "ImageGenerationAttempt" u ON u."conversationId" = c."id"
      WHERE ${scope}
      GROUP BY ${costGroup} evidence`),
    prisma.$queryRaw<VoiceTotal[]>(Prisma.sql`
      SELECT ${groupKey} AS groupKey,
        CASE WHEN ${validVoiceUsage} THEN ${voiceBand} ELSE NULL END AS band,
        COUNT(*) AS count,
        TOTAL(COALESCE(u."usageActiveSeconds", u."usageSeconds")) AS activeSeconds,
        TOTAL(u."usagePausedSeconds") AS pausedSeconds
      FROM "Conversation" c JOIN "VoiceSession" u ON u."conversationId" = c."id"
      WHERE ${scope}
      GROUP BY ${costGroup} band`),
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
