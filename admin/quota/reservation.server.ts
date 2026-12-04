import { Prisma, type ProviderSpendReservation } from "@prisma/client";
import { QuotaError, UnlinkedShopperError } from "../conversations/errors.server";
import prisma from "../db.server";
import { estimateModelUsage, estimateVoiceUsage } from "../pricing/estimate.server";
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

type TextSpendRequest = Omit<ProviderSpendRequest, "kind" | "conversationId"> & {
  conversationId: string;
  preferredUsd?: number;
};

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
export async function reserveProviderSpend(request: ProviderSpendRequest, tx?: Prisma.TransactionClient) {
  if ((request.kind === "probe") !== (request.conversationId === undefined))
    throw new RangeError("Invalid provider reservation ownership.");
  const required = validateReservation(request.usd, request.maxDurationMs);
  if (tx) await reserve(tx, request, required);
  else await prisma.$transaction(db => reserve(db, request, required));
}

/** One durable text allowance can serve several physical calls from a turn. */
export function reserveTextSpend(request: TextSpendRequest): Promise<number> {
  const required = validateReservation(request.usd, request.maxDurationMs);
  const preferred = request.preferredUsd === undefined ? required : decimalUsd(request.preferredUsd);
  if (Number(preferred) < Number(required)) throw new RangeError("Invalid preferred text allowance.");
  return prisma.$transaction(db => reserve(db, { ...request, kind: "text" }, required, preferred));
}

async function reserve(
  db: Prisma.TransactionClient,
  request: Omit<ProviderSpendRequest, "kind"> & { kind: ProviderSpendRequest["kind"] | "text" },
  required: string,
  preferred = required,
) {
  // Resolve immutable ownership before joining the global quota queue. For text
  // the action ID also anchors the originating reply if no timestamp was supplied.
  const { id, kind, conversationId, initiatedAt, maxDurationMs } = request;
  const usesMessageTime = kind === "text" && initiatedAt === undefined;
  const owner = conversationId
    ? Prisma.sql`
      SELECT TOP (1) @sessionId = s.[id]
      FROM [dbo].[Conversation] c
      JOIN [dbo].[RomanSession] s ON s.[profileId] = c.[romanProfileId]
      ${usesMessageTime
        ? Prisma.sql`JOIN [dbo].[ConversationMessage] m ON m.[id] = ${id}
            AND m.[conversationId] = c.[id] AND m.[role] IN (N'assistant', N'context')`
        : Prisma.empty}
      WHERE c.[id] = ${conversationId}
        AND s.[startedAt] <= ${usesMessageTime
          ? Prisma.sql`m.[createdAt]`
          : initiatedAt ?? Prisma.sql`SYSUTCDATETIME()`}
      ORDER BY s.[startedAt] DESC, s.[id] DESC;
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
  const [decision] = await db.$queryRaw<(
    { status: "granted"; usd: Prisma.Decimal } |
    { status: "unlinked" | "settings_missing" | "bound_or_closed" | "hard_spend" | "session_spend" }
  )[]>`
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
    DECLARE @preferred DECIMAL(19,9) = CONVERT(decimal(19,9), ${preferred});
    DECLARE @existingKind NVARCHAR(16), @existingConversation NVARCHAR(36), @existingSession NVARCHAR(36),
      @reserved DECIMAL(19,9) = 0, @charged DECIMAL(19,9), @expires DATETIME2;
    SELECT @existingKind = [kind], @existingConversation = [conversationId], @existingSession = [sessionId],
      @reserved = [reservedUsd], @charged = [chargedUsd], @expires = [windowEndsAt]
    FROM [dbo].[ProviderSpendReservation] WITH (UPDLOCK, ROWLOCK) WHERE [id] = ${id};
    IF @existingKind IS NOT NULL
    BEGIN
      IF @existingKind <> ${kind} OR @charged IS NOT NULL OR @expires <= @quotaNow
        OR (${kind} <> N'text' AND @reserved <> @required)
        OR EXISTS (
          SELECT @existingConversation, @existingSession
          EXCEPT SELECT CONVERT(nvarchar(max), ${conversationId ?? null}), @sessionId
        )
      BEGIN
        SELECT N'bound_or_closed' AS status;
        RETURN;
      END;
      IF @reserved >= @required
      BEGIN
        SELECT N'granted' AS status, @reserved AS usd;
        RETURN;
      END;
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

    IF @rollingUsed + (@required - @reserved) > @hardLimit
    BEGIN
      SELECT N'hard_spend' AS status;
      RETURN;
    END;
    IF @sessionId IS NOT NULL AND @sessionUsed + (@required - @reserved) > @sessionLimit
    BEGIN
      SELECT N'session_spend' AS status;
      RETURN;
    END;
    DECLARE @grant DECIMAL(19,9) = CASE
      WHEN @rollingUsed + (@preferred - @reserved) <= @hardLimit
        AND (@sessionId IS NULL OR @sessionUsed + (@preferred - @reserved) <= @sessionLimit)
      THEN @preferred ELSE @required END;

    IF @existingKind IS NULL
      INSERT INTO [dbo].[ProviderSpendReservation] ([id], [kind], [conversationId], [sessionId], [reservedUsd], [createdAt], [windowEndsAt])
      VALUES (${id}, ${kind}, ${conversationId ?? null}, @sessionId, @grant, @quotaNow, DATEADD(millisecond, ${maxDurationMs + rollingSpendMs}, @quotaNow));
    ELSE
      UPDATE [dbo].[ProviderSpendReservation] SET [reservedUsd] = @grant WHERE [id] = ${id};
    SELECT N'granted' AS status, @grant AS usd;`;
  switch (decision?.status) {
    case "granted": return Number(decision.usd);
    case "unlinked": throw new UnlinkedShopperError();
    case "settings_missing": throw new Error("Roman quota settings are missing.");
    case "bound_or_closed": throw new Error("Provider spend reservation is already bound or closed.");
    case "hard_spend":
    case "session_spend": throw new QuotaError(decision.status);
    default: throw new Error("Provider spend reservation returned no decision.");
  }
}

/** Settle budget exposure independently from the physical model receipts. */
export function settleTextSpend(id: string, conversationId: string, usd: number, tx: Prisma.TransactionClient = prisma) {
  return closeReservation(tx, id, usd, { conversationId });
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

async function closeReservation(
  db: Prisma.TransactionClient,
  id: string,
  usd: number,
  scope: "physical" | "probe" | { conversationId: string } = "physical",
) {
  const match = scope === "physical" ? Prisma.sql`[kind] <> N'text'`
    : scope === "probe" ? Prisma.sql`[kind] = N'probe'`
    : Prisma.sql`[kind] = N'text' AND [conversationId] = ${scope.conversationId}`;
  await db.$executeRaw(Prisma.sql`
    UPDATE [dbo].[ProviderSpendReservation]
    SET [chargedUsd] = CONVERT(decimal(19,9), ${decimalUsd(usd)}),
        [windowEndsAt] = DATEADD(hour, 24, SYSUTCDATETIME())
    WHERE [id] = ${id} AND [chargedUsd] IS NULL AND ${match}`);
}
