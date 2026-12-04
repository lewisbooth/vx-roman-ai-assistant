import { Prisma } from "@prisma/client";

export const rollingSpendMs = 24 * 60 * 60_000;

function sessionSpendSql(now: Date | Prisma.Sql, sessionWhere: Prisma.Sql) {
  return Prisma.sql`
    SELECT N'session' AS quotaScope, SUM([chargedUsd]) AS chargedUsd,
      SUM(CASE WHEN [chargedUsd] IS NULL THEN [reservedUsd] END) AS reservedUsd,
      COUNT_BIG(CASE WHEN [chargedUsd] IS NULL THEN 1 END) AS unpriced
    FROM [dbo].[ProviderSpendReservation] WHERE ${sessionWhere} AND [createdAt] <= ${now}
      AND ([chargedUsd] IS NOT NULL OR [windowEndsAt] > ${now})`;
}

export function quotaSpendSql(now: Date | Prisma.Sql, sessionWhere: Prisma.Sql) {
  return Prisma.sql`
    SELECT N'rolling' AS quotaScope, SUM([chargedUsd]) AS chargedUsd,
      SUM(CASE WHEN [chargedUsd] IS NULL THEN [reservedUsd] END) AS reservedUsd,
      COUNT_BIG(CASE WHEN [chargedUsd] IS NULL THEN 1 END) AS unpriced
    FROM [dbo].[ProviderSpendReservation] WHERE [windowEndsAt] > ${now} AND [createdAt] <= ${now}
    UNION ALL
    ${sessionSpendSql(now, sessionWhere)}`;
}

type SpendTotals = {
  quotaScope: "rolling" | "session";
  chargedUsd: Prisma.Decimal | null;
  reservedUsd: Prisma.Decimal | null;
  unpriced: bigint;
};

/** Advisor admission only reads this shopper's indexed spend, not the global window. */
export async function readSessionExposureUsd(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">, sessionId: string, now: Date | Prisma.Sql,
) {
  const [spend] = await tx.$queryRaw<SpendTotals[]>(sessionSpendSql(now, Prisma.sql`[sessionId] = ${sessionId}`));
  return Number(spend?.chargedUsd ?? 0) + Number(spend?.reservedUsd ?? 0);
}

/** Only the priced quota ledger is read on admission. Physical receipts are
 * priced once at settlement (or imported once at the cutover). */
export async function readQuotaSpend(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  { now, sessionId, conversationId }: { now: Date; sessionId?: string; conversationId?: string },
) {
  const sessionWhere = sessionId
    ? Prisma.sql`[sessionId] = ${sessionId}`
    : conversationId ? Prisma.sql`[conversationId] = ${conversationId}` : Prisma.sql`1 = 0`;
  const exposure = await tx.$queryRaw<SpendTotals[]>(quotaSpendSql(now, sessionWhere));
  const [rollingExposure, sessionExposure] = [
    exposure.find(row => row.quotaScope === "rolling"),
    exposure.find(row => row.quotaScope === "session"),
  ];
  return {
    rollingUsd: Number(rollingExposure?.chargedUsd ?? 0),
    sessionUsd: Number(sessionExposure?.chargedUsd ?? 0),
    rollingReservedUsd: Number(rollingExposure?.reservedUsd ?? 0),
    sessionReservedUsd: Number(sessionExposure?.reservedUsd ?? 0),
    rollingUnpriced: Number(rollingExposure?.unpriced ?? 0),
    sessionUnpriced: Number(sessionExposure?.unpriced ?? 0),
  };
}
