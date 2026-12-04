import type { Prisma, ProviderSpendReservation } from "@prisma/client";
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

// Decimal(19,9) keeps comparison arithmetic independent of SQL float sums.
function decimalUsd(usd: number) {
  if (!Number.isFinite(usd) || usd < 0 || usd >= 1_000_000_000)
    throw new RangeError("Invalid provider spend amount.");
  return (Math.ceil(usd * 1_000_000_000) / 1_000_000_000).toFixed(9);
}

/** Serialize exposure checks and dispatch reservations across every replica. */
export async function reserveProviderSpend(request: ProviderSpendRequest, tx?: Prisma.TransactionClient) {
  if (!(request.usd > 0) || !Number.isSafeInteger(request.maxDurationMs) ||
      request.maxDurationMs <= 0 || request.maxDurationMs > rollingSpendMs)
    throw new RangeError("Invalid provider reservation bounds.");
  if ((request.kind === "probe") !== (request.conversationId === undefined))
    throw new RangeError("Invalid provider reservation ownership.");
  const reservedUsd = decimalUsd(request.usd);
  if (tx) return reserve(tx, request, reservedUsd);
  await prisma.$transaction(db => reserve(db, request, reservedUsd));
}

async function reserve(
  db: Prisma.TransactionClient, request: ProviderSpendRequest, reservedUsd: string,
) {
  const limits = await lockQuotaSettings(db);
  const { now } = limits;
  let sessionId: string | undefined;
  if (request.conversationId) {
    const chat = await db.conversation.findUniqueOrThrow({
      where: { id: request.conversationId }, select: { romanProfileId: true },
    });
    if (!chat.romanProfileId) throw new UnlinkedShopperError();
    const session = await db.romanSession.findFirst({
      where: { profileId: chat.romanProfileId, startedAt: { lte: request.initiatedAt ?? now } },
      orderBy: { startedAt: "desc" }, select: { id: true },
    });
    if (!session) throw new UnlinkedShopperError();
    sessionId = session.id;
  }
  const spend = await readQuotaSpend(db, { now, sessionId });
  if (exceeds(spend.rollingUsd + spend.rollingReservedUsd, reservedUsd, Number(limits.hardSpendUsd)))
    throw new QuotaError("hard_spend");
  if (sessionId && exceeds(
    spend.sessionUsd + spend.sessionReservedUsd, reservedUsd, Number(limits.sessionSpendUsd),
  )) throw new QuotaError("session_spend");
  await db.providerSpendReservation.create({
    data: {
      id: request.id, kind: request.kind, conversationId: request.conversationId,
      sessionId, reservedUsd, createdAt: now,
      windowEndsAt: new Date(now.getTime() + request.maxDurationMs + rollingSpendMs),
    },
  });
}

function exceeds(usedUsd: number, requestedUsd: string, limitUsd: number) {
  return Number((usedUsd + Number(requestedUsd)).toFixed(9)) > limitUsd;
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

async function closeReservation(db: Prisma.TransactionClient, id: string, usd: number, kind?: "probe") {
  const [{ now }] = await db.$queryRaw<{ now: Date }[]>`SELECT SYSUTCDATETIME() AS [now]`;
  await db.providerSpendReservation.updateMany({
    where: { id, kind, chargedUsd: null },
    data: { chargedUsd: decimalUsd(usd), windowEndsAt: new Date(now.getTime() + rollingSpendMs) },
  });
}
