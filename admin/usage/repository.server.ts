import type { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { releaseUnsentProviderSpend, reserveProviderSpend, settleProviderSpend } from "../quota/reservation.server";
import { estimateTokenReservationUsd } from "../quota/reservation-prices.server";
import type { ModelUsageBudget, ModelUsageUpdate, VoiceUsage } from "./contracts";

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
  options: { db?: Prisma.TransactionClient; settleUnavailable?: boolean; budget?: ModelUsageBudget } = {},
): Promise<void> {
  if (!options.budget)
    return writeModelUsage(options.db ?? prisma, conversationId, assistantId, usage, options.settleUnavailable);

  const budget = options.budget;
  const write = async (db: Prisma.TransactionClient) => {
    if (typeof budget === "object") {
      if (usage.status !== "pending") throw new Error("A model reservation requires a pending usage record.");
      const source = await db.conversationMessage.findFirstOrThrow({
        where: { id: assistantId, conversationId },
        select: { createdAt: true },
      });
      await reserveProviderSpend({
        id: usage.id,
        kind: "model",
        conversationId,
        initiatedAt: source.createdAt,
        usd: estimateTokenReservationUsd(usage.model, budget.maxInputTokens, budget.maxOutputTokens),
        maxDurationMs: budget.maxDurationMs,
      }, db);
    } else if (usage.status === "pending") {
      throw new Error("Pending model usage requires a reservation.");
    }
    await writeModelUsage(db, conversationId, assistantId, usage, options.settleUnavailable);
    if (budget === "no_charge") await releaseUnsentProviderSpend(usage.id, db);
    if (budget === "settle") await settleProviderSpend(usage.id, db);
  };
  return options.db ? write(options.db) : prisma.$transaction(write, { isolationLevel: "ReadCommitted" });
}

async function writeModelUsage(
  db: Prisma.TransactionClient,
  conversationId: string,
  assistantId: string,
  usage: ModelUsageUpdate,
  settleUnavailable = false,
): Promise<void> {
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
  const now = new Date();
  // Lock the receipt key until the owner-checked insert or terminal advance
  // finishes. Analysis may receive measured usage after its expired claim was
  // marked unavailable. All other terminal receipts remain immutable.
  const changed = await db.$executeRaw`
    MERGE INTO [ModelUsage] WITH (HOLDLOCK) AS existing
    USING (
      SELECT ${usage.id} AS [id], message.[conversationId], message.[id] AS [assistantId],
        ${usage.model} AS [model], ${usage.serviceTier} AS [serviceTier], ${usage.status} AS [status],
        ${usage.inputTokens} AS [inputTokens], ${usage.cachedInputTokens} AS [cachedInputTokens],
        ${usage.cacheWriteInputTokens} AS [cacheWriteInputTokens], ${usage.outputTokens} AS [outputTokens],
        ${usage.reasoningTokens} AS [reasoningTokens], ${usage.totalTokens} AS [totalTokens],
        ${now} AS [createdAt], CASE WHEN ${usage.status} <> N'pending' THEN ${now} END AS [completedAt]
      FROM [ConversationMessage] AS message
      WHERE message.[id] = ${assistantId} AND message.[conversationId] = ${conversationId}
        AND message.[role] IN (N'assistant', N'context')
    ) AS receipt
    ON existing.[id] = receipt.[id]
    WHEN MATCHED AND existing.[conversationId] = receipt.[conversationId]
      AND existing.[assistantId] = receipt.[assistantId]
      AND (existing.[status] = N'pending' OR (
        existing.[status] = N'unavailable' AND ${settleUnavailable && hasReportedCounts} = 1
      )) AND receipt.[status] <> N'pending'
      THEN UPDATE SET [model] = receipt.[model], [serviceTier] = receipt.[serviceTier], [status] = receipt.[status],
        [inputTokens] = receipt.[inputTokens], [cachedInputTokens] = receipt.[cachedInputTokens],
        [cacheWriteInputTokens] = receipt.[cacheWriteInputTokens], [outputTokens] = receipt.[outputTokens],
        [reasoningTokens] = receipt.[reasoningTokens], [totalTokens] = receipt.[totalTokens],
        [completedAt] = receipt.[completedAt]
    WHEN NOT MATCHED THEN INSERT (
      [id], [conversationId], [assistantId], [model], [serviceTier], [status],
      [inputTokens], [cachedInputTokens], [cacheWriteInputTokens], [outputTokens],
      [reasoningTokens], [totalTokens], [createdAt], [completedAt]
    ) VALUES (
      receipt.[id], receipt.[conversationId], receipt.[assistantId], receipt.[model], receipt.[serviceTier], receipt.[status],
      receipt.[inputTokens], receipt.[cachedInputTokens], receipt.[cacheWriteInputTokens], receipt.[outputTokens],
      receipt.[reasoningTokens], receipt.[totalTokens], receipt.[createdAt], receipt.[completedAt]
    );
  `;
  if (changed === 1) return;

  // Only a no-op needs a read to distinguish an authorized replay from an
  // unknown reply owner or a receipt UUID already bound to another reply.
  const replay = await db.modelUsage.findFirst({
    where: {
      id: usage.id,
      conversationId,
      assistantId,
      assistant: { conversationId, role: { in: ["assistant", "context"] } },
    },
    select: { id: true },
  });
  if (!replay) throw new Error("Usage owner could not be found or does not match.");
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
