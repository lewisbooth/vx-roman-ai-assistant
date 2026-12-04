import { Prisma, type ProviderSpendReservation } from "@prisma/client";
import { QuotaError, UnlinkedShopperError } from "../conversations/errors.server";
import prisma from "../db.server";
import { estimateModelUsage, estimateVoiceUsage } from "../pricing/estimate.server";
import { lockSqlResource } from "../sql-lock.server";
import { quotaSettingsLockSql } from "./repository.server";
import { tokenChargeCeilingUsd } from "./reservation-prices.server";
import { quotaSpendSql, rollingSpendMs } from "./spend.server";

type ProviderSpendRequest = {
  id: string;
  kind: "model" | "image" | "voice" | "probe";
  conversationId?: string;
  initiatedAt?: Date;
  usd: number;
  maxDurationMs: number;
};

type MediaSpendRequest = ProviderSpendRequest & {
  kind: "model" | "image";
  conversationId: string;
};

function providerAttemptOwnerSql(conversationId: string, initiatedAt?: Date) {
  return Prisma.sql`
    SELECT TOP (1) @sessionId = s.[id]
    FROM [dbo].[Conversation] c
    JOIN [dbo].[RomanSession] s ON s.[profileId] = c.[romanProfileId]
    WHERE c.[id] = ${conversationId}
      AND s.[startedAt] <= ${initiatedAt ?? Prisma.sql`SYSUTCDATETIME()`}
    ORDER BY s.[startedAt] DESC, s.[id] DESC;`;
}

// Decimal(19,9) keeps comparison arithmetic independent of SQL float sums.
function decimalUsd(usd: number) {
  if (!Number.isFinite(usd) || usd < 0 || usd >= 1_000_000_000)
    throw new RangeError("Invalid provider spend amount.");
  return (Math.ceil(usd * 1_000_000_000) / 1_000_000_000).toFixed(9);
}

function validateReservation(usd: number, maxDurationMs: number) {
  if (!(usd > 0) || !Number.isSafeInteger(maxDurationMs) ||
      maxDurationMs <= 0 || maxDurationMs > rollingSpendMs)
    throw new RangeError("Invalid provider reservation bounds.");
  return decimalUsd(usd);
}

/** Reserve before dispatch. Repeating the same open ID does not reserve again. */
export async function reserveProviderSpend(
  request: ProviderSpendRequest & { kind: "voice" | "probe" },
  tx?: Prisma.TransactionClient,
) {
  if ((request.kind === "probe") !== (request.conversationId === undefined))
    throw new RangeError("Invalid provider reservation ownership.");
  const required = validateReservation(request.usd, request.maxDurationMs);
  if (tx) await reserve(tx, request, required);
  else await prisma.$transaction(db => reserve(db, request, required));
}

async function reserve(
  db: Prisma.TransactionClient,
  request: ProviderSpendRequest,
  required: string,
) {
  // Resolve immutable ownership before joining the global quota queue.
  const { id, kind, conversationId, initiatedAt, maxDurationMs } = request;
  const owner = conversationId
    ? Prisma.sql`
      ${providerAttemptOwnerSql(conversationId, initiatedAt)}
      IF @sessionId IS NULL
      BEGIN
        SELECT N'unlinked' AS status;
        RETURN;
      END;`
    : Prisma.empty;
  const spend = quotaSpendSql(Prisma.sql`@quotaNow`, conversationId
    ? Prisma.sql`[sessionId] = @sessionId`
    : Prisma.sql`1 = 0`);

  // The caller owns the transaction. Keep lock acquisition and the ledger
  // read as separate SQL statements so RCSI sees any previous grant after waiting.
  const [decision] = await db.$queryRaw<{
    status: "granted" | "unlinked" | "settings_missing" | "bound_or_closed" | "hard_spend" | "session_spend";
  }[]>`
    DECLARE @sessionId NVARCHAR(36);
    ${owner}
    ${quotaSettingsLockSql}
    IF @lockedSettings IS NULL
    BEGIN
      SELECT N'settings_missing' AS status;
      RETURN;
    END;

    DECLARE @quotaNow DATETIME2(3) = SYSUTCDATETIME();
    DECLARE @hardLimit DECIMAL(11,2), @sessionLimit DECIMAL(11,2);
    SELECT @hardLimit = [hardSpendUsd], @sessionLimit = [sessionSpendUsd]
    FROM [dbo].[RomanQuotaSettings] WHERE [id] = @lockedSettings;
    DECLARE @required DECIMAL(19,9) = CONVERT(decimal(19,9), ${required});
    DECLARE @existingKind NVARCHAR(16), @existingConversation NVARCHAR(36), @existingSession NVARCHAR(36),
      @reserved DECIMAL(19,9) = 0, @charged DECIMAL(19,9), @expires DATETIME2;
    SELECT @existingKind = [kind], @existingConversation = [conversationId], @existingSession = [sessionId],
      @reserved = [reservedUsd], @charged = [chargedUsd], @expires = [windowEndsAt]
    FROM [dbo].[ProviderSpendReservation] WITH (UPDLOCK, ROWLOCK) WHERE [id] = ${id};
    IF @existingKind IS NOT NULL
    BEGIN
      IF @existingKind <> ${kind} OR @charged IS NOT NULL OR @expires <= @quotaNow
        OR @reserved <> @required
        OR EXISTS (
          SELECT @existingConversation, @existingSession
          EXCEPT SELECT CONVERT(nvarchar(max), ${conversationId ?? null}), @sessionId
        )
      BEGIN
        SELECT N'bound_or_closed' AS status;
        RETURN;
      END;
      SELECT N'granted' AS status;
      RETURN;
    END;

    -- SUM widens to decimal(38,9). Narrow the sums before adding so the
    -- addition still has room for all nine fractional digits.
    DECLARE @rollingUsed DECIMAL(28,9), @sessionUsed DECIMAL(28,9);
    SELECT @rollingUsed = MAX(CASE WHEN quotaScope = N'rolling' THEN usedUsd ELSE 0 END),
      @sessionUsed = MAX(CASE WHEN quotaScope = N'session' THEN usedUsd ELSE 0 END)
    FROM (
      SELECT quotaScope,
        CONVERT(decimal(28,9), COALESCE(chargedUsd, 0)) +
        CONVERT(decimal(28,9), COALESCE(reservedUsd, 0)) AS usedUsd
      FROM (${spend}) totals
    ) exposure;

    IF @rollingUsed + @required > @hardLimit
    BEGIN
      SELECT N'hard_spend' AS status;
      RETURN;
    END;
    IF @sessionId IS NOT NULL AND @sessionUsed + @required > @sessionLimit
    BEGIN
      SELECT N'session_spend' AS status;
      RETURN;
    END;
    INSERT INTO [dbo].[ProviderSpendReservation] ([id], [kind], [conversationId], [sessionId], [reservedUsd], [createdAt], [windowEndsAt])
    VALUES (${id}, ${kind}, ${conversationId ?? null}, @sessionId, @required, @quotaNow,
      DATEADD(millisecond, ${maxDurationMs + rollingSpendMs}, @quotaNow));
    SELECT N'granted' AS status;`;
  switch (decision?.status) {
    case "granted": return;
    case "unlinked": throw new UnlinkedShopperError();
    case "settings_missing": throw new Error("Roman quota settings are missing.");
    case "bound_or_closed": throw new Error("Provider spend reservation is already bound or closed.");
    case "hard_spend":
    case "session_spend": throw new QuotaError(decision.status);
    default: throw new Error("Provider spend reservation returned no decision.");
  }
}

/** Keep attempt ownership and an ambiguity ceiling, without holding or checking quota. */
export async function recordProviderAttempt(request: MediaSpendRequest, tx?: Prisma.TransactionClient) {
  const { id, kind, conversationId, initiatedAt, maxDurationMs } = request;
  const ceiling = validateReservation(request.usd, maxDurationMs);
  const record = async (db: Prisma.TransactionClient) => {
    // Only a duplicate attempt may wait on this lock, never another shopper's work.
    await lockSqlResource(db, `RomanProviderSpend:${id}`);
    const [row] = await db.$queryRaw<{ status: "recorded" | "unlinked" | "bound_or_closed" }[]>`
      DECLARE @sessionId NVARCHAR(36), @now DATETIME2(3) = SYSUTCDATETIME();
      ${providerAttemptOwnerSql(conversationId, initiatedAt)}
      IF @sessionId IS NULL
      BEGIN
        SELECT N'unlinked' AS status;
        RETURN;
      END;
      IF EXISTS (SELECT 1 FROM [dbo].[ProviderSpendReservation] WHERE [id] = ${id})
      BEGIN
        SELECT CASE WHEN EXISTS (
          SELECT 1 FROM [dbo].[ProviderSpendReservation] WHERE [id] = ${id}
            AND [kind] = ${kind} AND [conversationId] = ${conversationId} AND [sessionId] = @sessionId
            AND [reservedUsd] = CONVERT(decimal(19,9), ${ceiling})
            AND [chargedUsd] IS NULL AND [windowEndsAt] > @now
        ) THEN N'recorded' ELSE N'bound_or_closed' END AS status;
        RETURN;
      END;
      INSERT INTO [dbo].[ProviderSpendReservation] ([id], [kind], [conversationId], [sessionId], [reservedUsd], [createdAt], [windowEndsAt])
      VALUES (${id}, ${kind}, ${conversationId}, @sessionId, CONVERT(decimal(19,9), ${ceiling}), @now,
        DATEADD(millisecond, ${maxDurationMs + rollingSpendMs}, @now));
      SELECT N'recorded' AS status;`;
    if (row?.status === "unlinked") throw new UnlinkedShopperError();
    if (row?.status !== "recorded") throw new Error("Provider spend attempt is already bound or closed.");
  };
  if (tx) await record(tx);
  else await prisma.$transaction(record);
}

/** Record one already-priced advisor charge under the caller's receipt lock. */
export async function recordTextSpend(
  tx: Prisma.TransactionClient,
  { id, conversationId, sessionId, usd }: { id: string; conversationId: string; sessionId: string; usd: number },
) {
  const amount = decimalUsd(usd);
  const [result] = await tx.$queryRaw<{ recorded: boolean }[]>`
    DECLARE @owner NVARCHAR(36);
    SELECT TOP (1) @owner = s.[id]
    FROM [dbo].[ConversationMessage] m
    JOIN [dbo].[Conversation] c ON c.[id] = m.[conversationId]
    JOIN [dbo].[RomanSession] s ON s.[profileId] = c.[romanProfileId] AND s.[startedAt] <= m.[createdAt]
    WHERE m.[id] = ${id} AND m.[conversationId] = ${conversationId} AND m.[role] IN (N'assistant', N'context')
    ORDER BY s.[startedAt] DESC, s.[id] DESC;
    IF @owner IS NULL OR @owner <> ${sessionId}
    BEGIN
      SELECT CAST(0 AS bit) AS recorded;
      RETURN;
    END;

    IF EXISTS (SELECT 1 FROM [dbo].[ProviderSpendReservation] WHERE [id] = ${id})
    BEGIN
      SELECT CAST(CASE WHEN EXISTS (
        SELECT 1 FROM [dbo].[ProviderSpendReservation] WHERE [id] = ${id} AND [kind] = N'text'
        AND [conversationId] = ${conversationId} AND [sessionId] = @owner AND [chargedUsd] IS NOT NULL
      ) THEN 1 ELSE 0 END AS bit) AS recorded;
      RETURN;
    END;
    DECLARE @now DATETIME2 = SYSUTCDATETIME();
    INSERT INTO [dbo].[ProviderSpendReservation] ([id], [kind], [conversationId], [sessionId], [reservedUsd],
      [chargedUsd], [createdAt], [windowEndsAt])
    VALUES (${id}, N'text', ${conversationId}, @owner, 0, CONVERT(decimal(19,9), ${amount}), @now, DATEADD(hour, 24, @now));
    SELECT CAST(1 AS bit) AS recorded;`;
  if (!result?.recorded) throw new Error("Text spend owner could not be found or does not match.");
}

async function recordedCharge(
  db: Prisma.TransactionClient, reservation: ProviderSpendReservation,
): Promise<number | null> {
  const { id, kind } = reservation;
  if (kind === "model") {
    const usage = await db.modelUsage.findUnique({ where: { id } });
    if (!usage?.completedAt || usage.inputTokens === null || usage.outputTokens === null) return null;
    return estimateModelUsage(usage).usd ?? tokenChargeCeilingUsd(
      usage.model, usage.inputTokens, usage.outputTokens, usage.createdAt,
    );
  }
  if (kind === "image") {
    const usage = await db.imageGenerationAttempt.findUnique({
      where: { id }, select: { costUsd: true, costEvidence: true, usageValid: true },
    });
    if (!usage?.usageValid || !["reported", "estimated"].includes(usage.costEvidence)) return null;
    return usage.costUsd;
  }
  if (kind === "voice") {
    const usage = await db.voiceSession.findUnique({ where: { id } });
    // The confirmed final provider event can arrive before the app closes the row.
    return usage ? estimateVoiceUsage(usage).usd : null;
  }
  return null;
}

/** Replace the hold only after receiving an independently priceable bill. */
export async function settleProviderSpend(id: string, tx: Prisma.TransactionClient = prisma) {
  const current = await tx.providerSpendReservation.findUnique({ where: { id } });
  if (!current || current.chargedUsd !== null) return;
  const usd = await recordedCharge(tx, current);
  if (usd !== null) await closeReservation(tx, id, usd);
}

/** Account for provider health traffic, which has no associated customer artifact. */
export async function settleProbeSpend(id: string, usd?: number, tx: Prisma.TransactionClient = prisma) {
  if (usd !== undefined) await closeReservation(tx, id, usd, "probe");
}

/** Use only for a request known not to have incurred charge. */
export async function releaseUnsentProviderSpend(id: string, tx: Prisma.TransactionClient = prisma) {
  await closeReservation(tx, id, 0);
}

/** A terminal, possibly billed media attempt has no usable provider price. */
export async function settleUnconfirmedProviderSpend(id: string, tx: Prisma.TransactionClient = prisma) {
  await tx.$executeRaw`
    UPDATE [dbo].[ProviderSpendReservation]
    SET [chargedUsd] = [reservedUsd], [windowEndsAt] = DATEADD(hour, 24, SYSUTCDATETIME())
    WHERE [id] = ${id} AND [chargedUsd] IS NULL AND [kind] IN (N'model', N'image')`;
}

async function closeReservation(
  db: Prisma.TransactionClient,
  id: string,
  usd: number,
  scope: "physical" | "probe" = "physical",
) {
  const match = scope === "physical" ? Prisma.sql`[kind] <> N'text'`
    : Prisma.sql`[kind] = N'probe'`;
  await db.$executeRaw(Prisma.sql`
    UPDATE [dbo].[ProviderSpendReservation]
    SET [chargedUsd] = CONVERT(decimal(19,9), ${decimalUsd(usd)}),
        [windowEndsAt] = DATEADD(hour, 24, SYSUTCDATETIME())
    WHERE [id] = ${id} AND [chargedUsd] IS NULL AND ${match}`);
}
