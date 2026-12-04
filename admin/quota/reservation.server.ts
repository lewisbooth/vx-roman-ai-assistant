import { Prisma, type ProviderSpendReservation } from "@prisma/client";
import { QuotaError, UnlinkedShopperError } from "../conversations/errors.server";
import prisma from "../db.server";
import { estimateModelUsage, estimateVoiceUsage } from "../pricing/estimate.server";
import { lockQuotaSettings } from "./repository.server";
import { tokenChargeCeilingUsd } from "./reservation-prices.server";
import { rollingSpendMs, readQuotaSpend } from "./spend.server";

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
  let sessionId: string | null = null;
  if (conversationId) {
    const [session] = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT TOP (1) s.[id]
      FROM [dbo].[Conversation] c
      JOIN [dbo].[RomanSession] s ON s.[profileId] = c.[romanProfileId]
      ${kind === "text" && initiatedAt === undefined
        ? Prisma.sql`JOIN [dbo].[ConversationMessage] m ON m.[id] = ${id}
            AND m.[conversationId] = c.[id] AND m.[role] IN (N'assistant', N'context')`
        : Prisma.empty}
      WHERE c.[id] = ${conversationId}
        AND s.[startedAt] <= ${kind === "text" && initiatedAt === undefined
          ? Prisma.sql`m.[createdAt]`
          : initiatedAt ?? Prisma.sql`SYSUTCDATETIME()`}
      ORDER BY s.[startedAt] DESC, s.[id] DESC`);
    if (!session) throw new UnlinkedShopperError();
    sessionId = session.id;
  }
  const limits = await lockQuotaSettings(db);
  const { now } = limits;
  const [existing] = await db.$queryRaw<Pick<ProviderSpendReservation,
    "kind" | "conversationId" | "sessionId" | "reservedUsd" | "chargedUsd" | "windowEndsAt"
  >[]>`
    SELECT [kind], [conversationId], [sessionId], [reservedUsd], [chargedUsd], [windowEndsAt]
    FROM [dbo].[ProviderSpendReservation] WITH (UPDLOCK, ROWLOCK) WHERE [id] = ${id}`;
  const alreadyReserved = Number(existing?.reservedUsd ?? 0);
  if (existing) {
    if (
      existing.kind !== kind || existing.conversationId !== (conversationId ?? null) ||
      existing.sessionId !== sessionId || existing.chargedUsd !== null || existing.windowEndsAt <= now ||
      (kind !== "text" && alreadyReserved !== Number(required))
    ) throw new Error("Provider spend reservation is already bound or closed.");
    if (alreadyReserved >= Number(required)) return alreadyReserved;
  }
  const spend = await readQuotaSpend(db, { now, sessionId: sessionId ?? undefined });
  const rolling = spend.rollingUsd + spend.rollingReservedUsd;
  const session = spend.sessionUsd + spend.sessionReservedUsd;
  const requiredDelta = Number(required) - alreadyReserved;
  const preferredDelta = Number(preferred) - alreadyReserved;
  if (exceeds(rolling, requiredDelta, Number(limits.hardSpendUsd)))
    throw new QuotaError("hard_spend");
  if (sessionId && exceeds(session, requiredDelta, Number(limits.sessionSpendUsd)))
    throw new QuotaError("session_spend");

  const granted = !exceeds(rolling, preferredDelta, Number(limits.hardSpendUsd)) &&
      (!sessionId || !exceeds(session, preferredDelta, Number(limits.sessionSpendUsd)))
    ? preferred : required;
  if (existing) {
    await db.providerSpendReservation.update({ where: { id }, data: { reservedUsd: granted } });
  } else {
    await db.providerSpendReservation.create({
      data: {
        id, kind, conversationId, sessionId, reservedUsd: granted, createdAt: now,
        windowEndsAt: new Date(now.getTime() + maxDurationMs + rollingSpendMs),
      },
    });
  }
  return Number(granted);
}

function exceeds(usedUsd: number, requestedUsd: number, limitUsd: number) {
  return Number((usedUsd + requestedUsd).toFixed(9)) > limitUsd;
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
