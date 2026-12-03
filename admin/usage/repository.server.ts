import prisma from "../db.server";
import type { ModelUsageUpdate, VoiceUsage } from "./contracts";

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
): Promise<void> {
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
  // SQLite checks the reply owner, inserts the receipt, or advances it to a
  // terminal state in one statement. Terminal and repeat pending callbacks are no-ops.
  const changed = await prisma.$executeRaw`
    INSERT INTO "ModelUsage" (
      "id", "conversationId", "assistantId", "model", "serviceTier", "status",
      "inputTokens", "cachedInputTokens", "cacheWriteInputTokens", "outputTokens",
      "reasoningTokens", "totalTokens", "createdAt", "completedAt"
    )
    SELECT ${usage.id}, "conversationId", "id", ${usage.model}, ${usage.serviceTier}, ${usage.status},
      ${usage.inputTokens}, ${usage.cachedInputTokens}, ${usage.cacheWriteInputTokens},
      ${usage.outputTokens}, ${usage.reasoningTokens}, ${usage.totalTokens},
      ${now}, ${usage.status === "pending" ? null : now}
    FROM "ConversationMessage"
    WHERE "id" = ${assistantId} AND "conversationId" = ${conversationId}
      AND "role" IN ('assistant', 'context')
    ON CONFLICT ("id") DO UPDATE SET
      "model" = excluded."model", "serviceTier" = excluded."serviceTier", "status" = excluded."status",
      "inputTokens" = excluded."inputTokens", "cachedInputTokens" = excluded."cachedInputTokens",
      "cacheWriteInputTokens" = excluded."cacheWriteInputTokens", "outputTokens" = excluded."outputTokens",
      "reasoningTokens" = excluded."reasoningTokens", "totalTokens" = excluded."totalTokens",
      "completedAt" = excluded."completedAt"
    WHERE "ModelUsage"."conversationId" = excluded."conversationId"
      AND "ModelUsage"."assistantId" = excluded."assistantId"
      AND "ModelUsage"."status" = 'pending' AND excluded."status" <> 'pending'
  `;
  if (changed === 1) return;

  // Only a no-op needs a read to distinguish an authorized replay from an
  // unknown reply owner or a receipt UUID already bound to another reply.
  const replay = await prisma.modelUsage.findFirst({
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
