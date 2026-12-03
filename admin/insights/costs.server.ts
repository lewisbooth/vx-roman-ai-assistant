import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import type { CostSummary, ModelPrice } from "../pricing/contracts";
import { aggregateReceiptCosts } from "../pricing/aggregate.server";
import { emptyCostSummary } from "../pricing/estimate.server";
import { MODEL_PRICES } from "../pricing/rates.server";

/** One row per configured price/context band, plus one unpriced group.
 * Individual usage and provider payloads never leave the database for an overview. */
export async function getShopCostSummary(
  shop: string,
  prices: readonly ModelPrice[] = MODEL_PRICES,
) {
  return (await costSummaries(shop, prices)).get("") ?? emptyCostSummary();
}

/** Only the requested merchant page's accounting groups leave the database. */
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
      ? Prisma.sql`c.[id]`
      : grouping?.kind === "days"
        ? Prisma.sql`CONVERT(char(10), u.[createdAt], 23)`
        : null;
  const scope = Prisma.sql`c.[shop] = ${shop}
    ${grouping?.kind === "conversations" ? Prisma.sql`AND c.[id] IN (${Prisma.join(grouping.conversationIds)})` : Prisma.empty}
    ${grouping?.kind === "days" ? Prisma.sql`AND u.[createdAt] >= ${grouping.from} AND u.[createdAt] < ${grouping.toExclusive}` : Prisma.empty}`;
  return aggregateReceiptCosts(
    prisma,
    prices,
    (table) => Prisma.sql`FROM [Conversation] c JOIN ${table} u ON u.[conversationId] = c.[id]
      WHERE ${scope}`,
    groupKey,
  );
}
