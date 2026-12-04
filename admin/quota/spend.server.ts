import { Prisma } from "@prisma/client";
import { aggregateReceiptCosts } from "../pricing/aggregate.server";
import type { CostSummary } from "../pricing/contracts";
import { MODEL_PRICES } from "../pricing/rates.server";

export const rollingSpendMs = 24 * 60 * 60_000;

function unpriced(summary?: CostSummary) {
  return summary
    ? summary.unpricedModelCalls + summary.unpricedVoiceSessions + summary.unpricedImageAttempts
    : 0;
}

/** Price the trailing day and active exposure that can still enter it. */
export async function readQuotaSpend(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  { now, sessionId, conversationId }: { now: Date; sessionId?: string; conversationId?: string },
) {
  const rollingFrom = new Date(now.getTime() - rollingSpendMs);
  function source(table: Prisma.Sql, kind: "model" | "image" | "voice") {
    // Each physical receipt contributes once to each independent limit.
    // The global range includes receipts written before session tracking.
    const legacy = Prisma.sql`NOT EXISTS (
      SELECT 1 FROM [dbo].[ProviderSpendReservation] r WHERE r.[id] = u.[id] AND r.[kind] = ${kind}
    )`;
    const rolling = Prisma.sql`SELECT u.*, N'rolling' AS quotaScope
      FROM ${table} u WHERE u.[createdAt] > ${rollingFrom} AND u.[createdAt] <= ${now} AND ${legacy}`;
    let session = Prisma.empty;
    if (sessionId) {
      // A chat may span several visits. Use the initiating message, preview job,
      // or voice start to attribute queued work and retries to the original visit.
      // The receipt writer's clock can lag the SQL clock that admitted the visit.
      const ownerJoin = kind === "model"
        ? Prisma.sql`JOIN [ConversationMessage] actionOwner ON actionOwner.[id] = u.[assistantId]`
        : kind === "image"
          ? Prisma.sql`JOIN [VisualizationJob] actionOwner ON actionOwner.[id] = u.[jobId]`
          : Prisma.empty;
      const initiatedAt = kind === "voice" ? Prisma.sql`u.[createdAt]` : Prisma.sql`actionOwner.[createdAt]`;
      session = Prisma.sql`UNION ALL
        SELECT u.*, N'session' AS quotaScope
        FROM [RomanSession] s
        JOIN [Conversation] c ON c.[romanProfileId] = s.[profileId]
        JOIN ${table} u ON u.[conversationId] = c.[id]
        ${ownerJoin}
        WHERE s.[id] = ${sessionId}
          AND u.[createdAt] <= ${now} AND ${initiatedAt} >= s.[startedAt] AND ${legacy}
          AND NOT EXISTS (SELECT 1 FROM [RomanSession] later
            WHERE later.[profileId] = s.[profileId] AND later.[startedAt] > s.[startedAt]
              AND later.[startedAt] <= ${initiatedAt})`;
    } else if (conversationId) {
      session = Prisma.sql`UNION ALL
        SELECT u.*, N'session' AS quotaScope
        FROM ${table} u WHERE u.[conversationId] = ${conversationId} AND u.[createdAt] <= ${now} AND ${legacy}`;
    }
    return Prisma.sql`FROM (${rolling} ${session}) u`;
  }
  // Connected voice accrues even while awaiting final provider usage. A closed
  // call or lost lease bounds the provisional estimate. A final receipt replaces it.
  const voiceEnd = Prisma.sql`CASE
    WHEN u.[closedAt] < ${now} AND u.[closedAt] <= u.[leaseExpiresAt] THEN u.[closedAt]
    WHEN u.[leaseExpiresAt] < ${now} THEN u.[leaseExpiresAt] ELSE ${now} END`;
  const voiceSeconds = Prisma.sql`COALESCE(u.[usageSeconds], CASE WHEN u.[providerId] IS NOT NULL
    THEN DATEDIFF_BIG(millisecond, u.[createdAt], ${voiceEnd}) / 1000.0 END)`;
  const totals = await aggregateReceiptCosts(tx, MODEL_PRICES, source, Prisma.sql`u.[quotaScope]`, voiceSeconds);
  // A reservation supersedes its provider receipt only in this quota projection.
  // Read it after legacy receipts so a concurrent dispatch can only overcount.
  const sessionWhere = sessionId
    ? Prisma.sql`[sessionId] = ${sessionId}`
    : conversationId ? Prisma.sql`[conversationId] = ${conversationId}` : Prisma.sql`1 = 0`;
  const exposure = await tx.$queryRaw<{
    quotaScope: "rolling" | "session";
    chargedUsd: Prisma.Decimal | null;
    reservedUsd: Prisma.Decimal | null;
    unpriced: bigint;
  }[]>(Prisma.sql`
    SELECT N'rolling' AS quotaScope, SUM([chargedUsd]) AS chargedUsd,
      SUM(CASE WHEN [chargedUsd] IS NULL THEN [reservedUsd] END) AS reservedUsd,
      COUNT_BIG(CASE WHEN [chargedUsd] IS NULL THEN 1 END) AS unpriced
    FROM [dbo].[ProviderSpendReservation] WHERE [windowEndsAt] > ${now} AND [createdAt] <= ${now}
    UNION ALL
    SELECT N'session', SUM([chargedUsd]),
      SUM(CASE WHEN [chargedUsd] IS NULL THEN [reservedUsd] END),
      COUNT_BIG(CASE WHEN [chargedUsd] IS NULL THEN 1 END)
    FROM [dbo].[ProviderSpendReservation] WHERE ${sessionWhere} AND [createdAt] <= ${now}`);
  const [rollingExposure, sessionExposure] = [
    exposure.find(row => row.quotaScope === "rolling"),
    exposure.find(row => row.quotaScope === "session"),
  ];
  const rolling = totals.get("rolling");
  const session = totals.get("session");
  return {
    rollingUsd: (rolling?.totalUsd ?? 0) + Number(rollingExposure?.chargedUsd ?? 0),
    sessionUsd: (session?.totalUsd ?? 0) + Number(sessionExposure?.chargedUsd ?? 0),
    rollingReservedUsd: Number(rollingExposure?.reservedUsd ?? 0),
    sessionReservedUsd: Number(sessionExposure?.reservedUsd ?? 0),
    rollingUnpriced: unpriced(rolling) + Number(rollingExposure?.unpriced ?? 0),
    sessionUnpriced: unpriced(session) + Number(sessionExposure?.unpriced ?? 0),
  };
}
