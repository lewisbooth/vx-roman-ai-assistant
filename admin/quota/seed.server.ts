import { Prisma, type PrismaClient } from "@prisma/client";
import { estimateModelUsage, estimateVoiceUsage } from "../pricing/estimate.server";
import { lockSqlResource } from "../sql-lock.server";
import { rollingSpendMs } from "./spend.server";

const BATCH = 128; // Stay below SQL Server's parameter limit on bulk insert.
const settings = {
  where: { id: 1 },
  select: { providerSpendCutoverAt: true, providerSpendSeededAt: true },
} as const;

type LegacyReceipt = {
  id: string; conversationId: string; sessionId: string | null; createdAt: Date;
  // A JS Date loses the sub-millisecond portion of a SQL Server cursor.
  cursorAt: string;
};
type Source = {
  table: Prisma.Sql;
  owner?: Prisma.Sql;
  initiatedAt: Prisma.Sql;
  fields: Prisma.Sql;
};

async function importReceipts<T extends LegacyReceipt>(
  tx: Prisma.TransactionClient, cutover: Date, kind: "model" | "image" | "voice",
  source: Source, charge: (receipt: T) => number | null,
) {
  const from = new Date(cutover.getTime() - rollingSpendMs);
  let previous: LegacyReceipt | undefined;
  for (;;) {
    const cursor = previous
      ? Prisma.sql`AND (u.[createdAt] > CONVERT(datetime2, ${previous.cursorAt}, 126)
          OR (u.[createdAt] = CONVERT(datetime2, ${previous.cursorAt}, 126) AND u.[id] > ${previous.id}))`
      : Prisma.empty;
    const rows: T[] = await tx.$queryRaw<T[]>`
      SELECT TOP (${BATCH}) u.[id], u.[conversationId], u.[createdAt],
        CONVERT(varchar(27), u.[createdAt], 126) AS [cursorAt],
        ownerSession.[id] AS [sessionId], ${source.fields}
      FROM ${source.table} AS u
      JOIN [dbo].[Conversation] c ON c.[id] = u.[conversationId]
      ${source.owner ?? Prisma.empty}
      OUTER APPLY (
        SELECT TOP (1) s.[id] FROM [dbo].[RomanSession] s
        WHERE s.[profileId] = c.[romanProfileId] AND s.[startedAt] <= ${source.initiatedAt}
        ORDER BY s.[startedAt] DESC, s.[id] DESC
      ) ownerSession
      WHERE u.[createdAt] > ${from} AND u.[createdAt] < ${cutover}
        AND NOT EXISTS (SELECT 1 FROM [dbo].[ProviderSpendReservation] r WHERE r.[id] = u.[id])
        ${cursor}
      ORDER BY u.[createdAt], u.[id]`;
    if (rows.length === 0) return;
    await tx.providerSpendReservation.createMany({
      data: rows.map((row) => ({
        id: row.id, kind, conversationId: row.conversationId, sessionId: row.sessionId,
        createdAt: row.createdAt, windowEndsAt: new Date(row.createdAt.getTime() + rollingSpendMs),
        reservedUsd: 0, chargedUsd: charge(row)?.toFixed(9) ?? null,
      })),
    });
    if (rows.length < BATCH) return;
    previous = rows.at(-1);
  }
}

type LegacyVoice = LegacyReceipt & Omit<Parameters<typeof estimateVoiceUsage>[0], "createdAt"> & {
  closedAt: Date | null; leaseExpiresAt: Date; providerId: string | null;
};

function legacyVoiceCharge(receipt: LegacyVoice, cutover: Date) {
  const estimateEnd = Math.min(+cutover, +receipt.leaseExpiresAt, +(receipt.closedAt ?? cutover));
  const usageSeconds = receipt.usageSeconds ??
    (receipt.providerId ? Math.max(0, estimateEnd - +receipt.createdAt) / 1000 : null);
  return estimateVoiceUsage({ ...receipt, usageSeconds }).usd;
}

/** Seed recent pre-cutover receipts before accepting work. This lock never participates in admission. */
export async function seedLegacyQuotaLedger(db: PrismaClient) {
  if ((await db.romanQuotaSettings.findUniqueOrThrow(settings)).providerSpendSeededAt) return;

  await db.$transaction(async (tx) => {
    await lockSqlResource(tx, "RomanQuotaLedgerSeed", 60_000);
    const gate = await tx.romanQuotaSettings.findUniqueOrThrow(settings);
    if (gate.providerSpendSeededAt) return;
    // The migration pins the cutoff so later deployments cannot re-import this version's per-call receipts.
    const cutover = gate.providerSpendCutoverAt;
    await importReceipts<LegacyReceipt & Parameters<typeof estimateModelUsage>[0]>(tx, cutover, "model", {
      table: Prisma.sql`[dbo].[ModelUsage]`,
      owner: Prisma.sql`JOIN [dbo].[ConversationMessage] m ON m.[id] = u.[assistantId]`,
      initiatedAt: Prisma.sql`m.[createdAt]`,
      fields: Prisma.sql`u.[model], u.[serviceTier], u.[inputTokens], u.[cachedInputTokens],
        u.[cacheWriteInputTokens], u.[outputTokens]`,
    }, (row) => estimateModelUsage(row).usd);
    await importReceipts<LegacyReceipt & {
      costUsd: number | null; usageValid: boolean; costEvidence: string | null;
    }>(tx, cutover, "image", {
      table: Prisma.sql`[dbo].[ImageGenerationAttempt]`,
      owner: Prisma.sql`JOIN [dbo].[VisualizationJob] j ON j.[id] = u.[jobId]`,
      initiatedAt: Prisma.sql`j.[createdAt]`,
      fields: Prisma.sql`u.[costUsd], u.[usageValid], u.[costEvidence]`,
    }, (row) => row.usageValid && (row.costEvidence === "reported" || row.costEvidence === "estimated") &&
      row.costUsd !== null && Number.isFinite(row.costUsd) && row.costUsd >= 0 ? row.costUsd : null);
    await importReceipts<LegacyVoice>(tx, cutover, "voice", {
      table: Prisma.sql`[dbo].[VoiceSession]`, initiatedAt: Prisma.sql`u.[createdAt]`,
      fields: Prisma.sql`u.[model], u.[usageSeconds], u.[usageActiveSeconds], u.[usagePausedSeconds],
        u.[closedAt], u.[leaseExpiresAt], u.[providerId]`,
    }, (row) => legacyVoiceCharge(row, cutover));

    await tx.$executeRaw`UPDATE [dbo].[RomanQuotaSettings] SET [providerSpendSeededAt] = SYSUTCDATETIME()
      WHERE [id] = 1`;
  }, { maxWait: 10_000, timeout: 120_000 });
}
