import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { recordTextSpend } from "../quota/reservation.server";
import { lockSqlResource } from "../sql-lock.server";
import type { ModelUsageReceipt, ModelUsageUpdate, VoiceUsage } from "./contracts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const modelName = /^[a-zA-Z0-9._:-]{1,100}$/;
const statuses = new Set([
  "pending",
  "completed",
  "failed",
  "incomplete",
  "unavailable",
]);

function tokenCount(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 0 &&
      value <= 2_147_483_647)
  );
}

/** Independent of reply status: cancellation must not discard reported usage. */
export async function recordModelUsage(
  conversationId: string,
  assistantId: string,
  usage: ModelUsageUpdate,
  { db, settleUnavailable = false, createdAt = new Date() }: {
    db?: Prisma.TransactionClient;
    settleUnavailable?: boolean;
    createdAt?: Date;
  } = {},
): Promise<void> {
  const write = (tx: Prisma.TransactionClient) => writeModelUsage(tx, conversationId, assistantId, [{
    usage, createdAt, completedAt: usage.status === "pending" ? null : new Date(),
  }], settleUnavailable);
  if (db) await write(db);
  else await prisma.$transaction(write, { isolationLevel: "ReadCommitted" });
}

/** Store physical receipts and one priced charge atomically. */
export async function recordReplyModelUsage(
  conversationId: string,
  assistantId: string,
  sessionId: string,
  receipts: readonly ModelUsageReceipt[],
  quotaUsd: number,
) {
  if (!receipts.length) return;
  await prisma.$transaction(async tx => {
    await writeModelUsage(tx, conversationId, assistantId, receipts, false);
    await recordTextSpend(tx, { id: assistantId, conversationId, sessionId, usd: quotaUsd });
  }, { isolationLevel: "ReadCommitted" });
}

function modelUsageRow({ usage, createdAt, completedAt }: ModelUsageReceipt) {
  const hasReportedCounts = usage.inputTokens !== null || usage.outputTokens !== null || usage.totalTokens !== null;
  const counts = [
    usage.inputTokens,
    usage.cachedInputTokens,
    usage.cacheWriteInputTokens,
    usage.outputTokens,
    usage.reasoningTokens,
    usage.totalTokens,
  ];
  if (
    !uuid.test(usage.id) ||
    !modelName.test(usage.model) ||
    (usage.serviceTier !== null &&
      !/^[a-z0-9_-]{1,40}$/.test(usage.serviceTier)) ||
    !statuses.has(usage.status) ||
    !counts.every(tokenCount) ||
    (usage.status === "pending" && counts.some((count) => count !== null)) ||
    (usage.cachedInputTokens !== null &&
      usage.inputTokens !== null &&
      usage.cachedInputTokens > usage.inputTokens) ||
    (usage.cacheWriteInputTokens !== null &&
      usage.inputTokens !== null &&
      usage.cacheWriteInputTokens + (usage.cachedInputTokens ?? 0) >
        usage.inputTokens) ||
    (usage.reasoningTokens !== null &&
      usage.outputTokens !== null &&
      usage.reasoningTokens > usage.outputTokens)
  ) {
    throw new Error("Invalid model usage.");
  }
  // Mixed VALUES rows must not infer SQL Server's default integer type for nulls.
  const serviceTier = usage.serviceTier === null ? Prisma.sql`CAST(NULL AS nvarchar(32))` : Prisma.sql`${usage.serviceTier}`;
  const completion = completedAt === null ? Prisma.sql`CAST(NULL AS datetime2)` : Prisma.sql`${completedAt}`;
  return Prisma.sql`(${usage.id}, ${usage.model}, ${serviceTier}, ${usage.status},
    ${usage.inputTokens}, ${usage.cachedInputTokens}, ${usage.cacheWriteInputTokens},
    ${usage.outputTokens}, ${usage.reasoningTokens}, ${usage.totalTokens},
    ${createdAt}, ${completion}, ${hasReportedCounts})`;
}

async function writeModelUsage(
  db: Prisma.TransactionClient,
  conversationId: string,
  assistantId: string,
  receipts: readonly ModelUsageReceipt[],
  settleUnavailable: boolean,
) {
  if (!receipts.length) return;
  const values = receipts.map(modelUsageRow);
  if (new Set(receipts.map(({ usage }) => usage.id)).size !== values.length)
    throw new Error("Invalid model usage.");
  if (conversationId.length > 36 || assistantId.length > 128)
    throw new Error("Usage owner could not be found or does not match.");

  // Only concurrent reports to the same reply serialize. Locking missing usage
  // keys would instead make independent replies contend on an empty index range.
  await lockSqlResource(db, `RomanModelUsage:${assistantId}`);
  const [result] = await db.$queryRaw<{ owned: boolean }[]>`
    DECLARE @conversationId nvarchar(36) = ${conversationId}, @assistantId nvarchar(128) = ${assistantId};
    IF NOT EXISTS (
      SELECT 1 FROM dbo.ConversationMessage
      WHERE [id] = @assistantId AND [conversationId] = @conversationId
        AND [role] IN (N'assistant', N'context')
    )
    BEGIN
      SELECT CAST(0 AS bit) AS [owned];
      RETURN;
    END;

    DECLARE @receipts TABLE (
      [id] nvarchar(36) PRIMARY KEY, [model] nvarchar(128), [serviceTier] nvarchar(32), [status] nvarchar(32),
      [inputTokens] int, [cachedInputTokens] int, [cacheWriteInputTokens] int, [outputTokens] int,
      [reasoningTokens] int, [totalTokens] int, [createdAt] datetime2, [completedAt] datetime2,
      [hasReportedCounts] bit, [matchedOwner] bit
    );
    INSERT INTO @receipts (
      [id], [model], [serviceTier], [status], [inputTokens], [cachedInputTokens], [cacheWriteInputTokens],
      [outputTokens], [reasoningTokens], [totalTokens], [createdAt], [completedAt], [hasReportedCounts]
    ) VALUES ${Prisma.join(values)};

    -- Check ownership in a normal versioned read. NULL denotes an unrecorded ID.
    UPDATE receipt
    SET [matchedOwner] = CASE WHEN existing.[assistantId] = @assistantId AND existing.[conversationId] = @conversationId
      THEN 1 ELSE 0 END
    FROM @receipts AS receipt JOIN dbo.ModelUsage AS existing ON existing.[id] = receipt.[id];

    IF EXISTS (SELECT 1 FROM @receipts WHERE [matchedOwner] = 0)
    BEGIN
      SELECT CAST(0 AS bit) AS [owned];
      RETURN;
    END;

    IF EXISTS (SELECT 1 FROM @receipts WHERE [matchedOwner] = 1 AND [status] <> N'pending')
      UPDATE existing
      SET [model] = receipt.[model], [serviceTier] = receipt.[serviceTier], [status] = receipt.[status],
        [inputTokens] = receipt.[inputTokens], [cachedInputTokens] = receipt.[cachedInputTokens],
        [cacheWriteInputTokens] = receipt.[cacheWriteInputTokens], [outputTokens] = receipt.[outputTokens],
        [reasoningTokens] = receipt.[reasoningTokens], [totalTokens] = receipt.[totalTokens],
        [completedAt] = receipt.[completedAt]
      FROM dbo.ModelUsage AS existing JOIN @receipts AS receipt ON existing.[id] = receipt.[id]
      WHERE existing.[conversationId] = @conversationId AND existing.[assistantId] = @assistantId
        AND receipt.[matchedOwner] = 1 AND receipt.[status] <> N'pending'
        AND (existing.[status] = N'pending' OR (
          existing.[status] = N'unavailable' AND ${settleUnavailable} = 1 AND receipt.[hasReportedCounts] = 1
        ));

    BEGIN TRY
      INSERT INTO dbo.ModelUsage (
        [id], [conversationId], [assistantId], [model], [serviceTier], [status], [inputTokens], [cachedInputTokens],
        [cacheWriteInputTokens], [outputTokens], [reasoningTokens], [totalTokens], [createdAt], [completedAt]
      )
      SELECT [id], @conversationId, @assistantId, [model], [serviceTier], [status], [inputTokens], [cachedInputTokens],
        [cacheWriteInputTokens], [outputTokens], [reasoningTokens], [totalTokens], [createdAt], [completedAt]
      FROM @receipts WHERE [matchedOwner] IS NULL;
    END TRY
    BEGIN CATCH
      -- Distinct owners accidentally racing the same UUID still cannot rebind it.
      IF ERROR_NUMBER() NOT IN (2601, 2627) THROW;
      SELECT CAST(0 AS bit) AS [owned];
      RETURN;
    END CATCH;
    SELECT CAST(1 AS bit) AS [owned];
  `;
  if (!result?.owned) throw new Error("Usage owner could not be found or does not match.");
}

function voiceDuration(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}

/** Only the trusted Live sideband supplies these final cumulative seconds. */
export async function recordVoiceUsage(
  conversationId: string,
  voiceId: string,
  usage: VoiceUsage,
): Promise<void> {
  const { model, seconds, activeSeconds, pausedSeconds } = usage;
  if (
    !modelName.test(model) ||
    (seconds !== null && !voiceDuration(seconds)) ||
    ((activeSeconds !== undefined || pausedSeconds !== undefined) &&
      (!voiceDuration(activeSeconds) ||
        !voiceDuration(pausedSeconds) ||
        !Number.isSafeInteger(activeSeconds) ||
        !Number.isSafeInteger(pausedSeconds) ||
        activeSeconds + pausedSeconds !== seconds))
  )
    throw new Error("Invalid voice usage.");
  const owner = await prisma.voiceSession.findFirst({
    where: { id: voiceId, conversationId },
    select: { id: true },
  });
  if (!owner) throw new Error("Usage owner could not be found.");
  await prisma.voiceSession.updateMany({
    where: { id: voiceId, conversationId, usageSeconds: null },
    data: {
      model,
      usageSeconds: seconds,
      usageActiveSeconds: activeSeconds ?? null,
      usagePausedSeconds: pausedSeconds ?? null,
    },
  });
}
