import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { conversationTimeline } from "../conversations/repository.server";
import {
  addCost,
  emptyCostSummary,
  estimateModelUsage,
  estimateVoiceUsage,
} from "../pricing/estimate.server";
import { MODEL_PRICES } from "../pricing/rates.server";
import {
  estimateImageUsage,
  parseImageRateSnapshot,
} from "../pricing/image-estimate.server";
import {
  getConversationCostSummaries,
  getShopCostSummary,
} from "./costs.server";
import type {
  ConversationInspection,
  ConversationListItem,
  ConversationOverview,
  UsageSummary,
} from "./contracts";

const pageSize = 25;
const modelCostFields = {
  id: true,
  model: true,
  serviceTier: true,
  createdAt: true,
  inputTokens: true,
  cachedInputTokens: true,
  cacheWriteInputTokens: true,
  outputTokens: true,
} satisfies Prisma.ModelUsageSelect;
const voiceCostFields = {
  id: true,
  model: true,
  createdAt: true,
  usageSeconds: true,
  usageActiveSeconds: true,
  usagePausedSeconds: true,
} satisfies Prisma.VoiceSessionSelect;
const conversationSummary = {
  id: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  turnCount: true,
  _count: { select: { voiceSessions: true } },
} satisfies Prisma.ConversationSelect;

interface ModelUsageTotals {
  inputTokens: bigint | null;
  cachedInputTokens: bigint | null;
  cacheWriteInputTokens: bigint | null;
  outputTokens: bigint | null;
  reasoningTokens: bigint | null;
  totalTokens: bigint | null;
  modelCalls: bigint;
  reportedModelCalls: bigint;
}

function listItem(
  row: Prisma.ConversationGetPayload<{ select: typeof conversationSummary }>,
  cost: ConversationListItem["cost"],
): ConversationListItem {
  if (row.status !== "active" && row.status !== "ended")
    throw new Error("Invalid stored conversation status.");
  return {
    id: row.id,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    turnCount: row.turnCount,
    voiceSessions: row._count.voiceSessions,
    cost,
  };
}

async function usageSummary(
  transaction: Prisma.TransactionClient,
  shop: string,
  conversationId?: string,
): Promise<UsageSummary> {
  // Every aggregate is independently scoped to the authenticated merchant.
  const where = {
    conversation: { shop, ...(conversationId ? { id: conversationId } : {}) },
  };
  const [[model], voice, reportedVoiceSessions] =
    await Promise.all([
      // Individual receipts use int, but a store can accumulate far more tokens.
      transaction.$queryRaw<ModelUsageTotals[]>(Prisma.sql`
        SELECT COUNT_BIG(*) AS modelCalls, COUNT_BIG(u.[totalTokens]) AS reportedModelCalls,
          SUM(CAST(u.[inputTokens] AS bigint)) AS inputTokens,
          SUM(CAST(u.[cachedInputTokens] AS bigint)) AS cachedInputTokens,
          SUM(CAST(u.[cacheWriteInputTokens] AS bigint)) AS cacheWriteInputTokens,
          SUM(CAST(u.[outputTokens] AS bigint)) AS outputTokens,
          SUM(CAST(u.[reasoningTokens] AS bigint)) AS reasoningTokens,
          SUM(CAST(u.[totalTokens] AS bigint)) AS totalTokens
        FROM [ModelUsage] u JOIN [Conversation] c ON c.[id] = u.[conversationId]
        WHERE c.[shop] = ${shop}
        ${conversationId ? Prisma.sql`AND c.[id] = ${conversationId}` : Prisma.empty}`),
      transaction.voiceSession.aggregate({
        where,
        _count: true,
        _sum: { usageSeconds: true },
      }),
      transaction.voiceSession.count({
        where: { ...where, usageSeconds: { not: null } },
      }),
    ]);
  const tokenCount = (value: bigint | null) => value === null ? null : Number(value);
  return {
    inputTokens: tokenCount(model.inputTokens),
    cachedInputTokens: tokenCount(model.cachedInputTokens),
    cacheWriteInputTokens: tokenCount(model.cacheWriteInputTokens),
    outputTokens: tokenCount(model.outputTokens),
    reasoningTokens: tokenCount(model.reasoningTokens),
    totalTokens: tokenCount(model.totalTokens),
    modelCalls: Number(model.modelCalls),
    reportedModelCalls: Number(model.reportedModelCalls),
    voiceSeconds: voice._sum.usageSeconds,
    voiceSessions: voice._count,
    reportedVoiceSessions,
  };
}

export async function getConversationOverview(
  shop: string,
  page = 1,
): Promise<ConversationOverview> {
  if (!Number.isSafeInteger(page) || page < 1 || page > 10_000)
    throw new RangeError("Invalid conversation page.");
  const [rows, conversations, endedConversations, failedReplies, usage, cost] =
    await Promise.all([
      prisma.conversation.findMany({
        where: { shop },
        select: conversationSummary,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize + 1,
      }),
      prisma.conversation.count({ where: { shop } }),
      prisma.conversation.count({ where: { shop, status: "ended" } }),
      prisma.conversationMessage.count({
        where: {
          conversation: { shop },
          role: { in: ["assistant", "context"] },
          status: "failed",
        },
      }),
      usageSummary(prisma, shop),
      getShopCostSummary(shop),
    ]);
  const pageRows = rows.slice(0, pageSize);
  const conversationCosts = await getConversationCostSummaries(
    shop,
    pageRows.map((row) => row.id),
  );
  return {
    page,
    hasNextPage: rows.length > pageSize,
    summary: {
      conversations,
      endedConversations,
      failedReplies,
      usage,
      cost,
    },
    conversations: pageRows.map((row) =>
      listItem(row, conversationCosts.get(row.id) ?? emptyCostSummary()),
    ),
    prices: MODEL_PRICES,
  };
}

export async function getConversationInspection(
  shop: string,
  id: string,
): Promise<ConversationInspection | null> {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  )
    return null;
  return prisma.$transaction(async (transaction) => {
    const row = await transaction.conversation.findFirst({
      where: { id, shop },
      select: {
        ...conversationSummary,
        origin: true,
        galleryOwnerId: true,
        messages: { orderBy: { sequence: "asc" } },
        voiceTranscripts: { orderBy: { sequence: "asc" } },
        toolInvocations: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            assistantId: true,
            providerCallId: true,
            name: true,
            status: true,
            createdAt: true,
            completedAt: true,
            error: true,
          },
        },
        modelUsage: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            ...modelCostFields,
            assistantId: true,
            status: true,
            reasoningTokens: true,
            totalTokens: true,
            completedAt: true,
          },
        },
        voiceSessions: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            ...voiceCostFields,
            status: true,
            closedAt: true,
            error: true,
          },
        },
        imageAttempts: {
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            id: true,
            jobId: true,
            ordinal: true,
            model: true,
            status: true,
            createdAt: true,
            completedAt: true,
            errorCode: true,
            textInputTokens: true,
            textCachedInputTokens: true,
            imageInputTokens: true,
            imageCachedInputTokens: true,
            imageOutputTokens: true,
            usageValid: true,
            rateSnapshotJson: true,
          },
        },
        windowPhotos: {
          select: {
            id: true,
            conversationId: true,
            title: true,
            width: true,
            height: true,
            uploadStatus: true,
            deletedAt: true,
          },
        },
        visualizationJobs: {
          select: {
            id: true,
            windowTitle: true,
            productTitle: true,
            width: true,
            height: true,
            status: true,
            error: true,
            resultKey: true,
            deletedAt: true,
          },
        },
      },
    });
    if (!row) return null;
    const messages = conversationTimeline(row).filter(
      (message) => message.parts.length > 0 || message.status === "failed",
    );
    // A named photo can be reused after End Chat. Resolve only exact saved
    // references belonging to this conversation's Gallery owner.
    const referencedWindowIds = messages.flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === "media"
          ? part.kind === "window" || part.kind === "renamed"
            ? [part.windowId]
            : part.kind === "windows"
              ? part.windowIds
              : []
          : [],
      ),
    );
    const reusedWindows =
      row.galleryOwnerId && referencedWindowIds.length
        ? await transaction.windowPhoto.findMany({
            where: {
              ownerId: row.galleryOwnerId,
              id: { in: [...new Set(referencedWindowIds)] },
            },
            select: {
              id: true,
              conversationId: true,
              title: true,
              width: true,
              height: true,
              uploadStatus: true,
              deletedAt: true,
            },
          })
        : [];
    const cost = emptyCostSummary();
    const modelUsage = row.modelUsage.map((usage) => {
      const estimate = estimateModelUsage(usage);
      addCost(cost, "model", estimate);
      return {
        ...usage,
        cost: estimate,
        createdAt: usage.createdAt.toISOString(),
        completedAt: usage.completedAt?.toISOString() ?? null,
      };
    });
    const voiceSessions = row.voiceSessions.map((voice) => {
      const estimate = estimateVoiceUsage(voice);
      addCost(cost, "voice", estimate);
      return {
        ...voice,
        cost: estimate,
        createdAt: voice.createdAt.toISOString(),
        closedAt: voice.closedAt?.toISOString() ?? null,
      };
    });
    const imageAttempts = row.imageAttempts.map(
      ({ rateSnapshotJson, usageValid, ...attempt }) => {
        const estimate = estimateImageUsage(
          { ...attempt, usageValid },
          parseImageRateSnapshot(rateSnapshotJson),
        );
        addCost(cost, "image", estimate);
        return {
          ...attempt,
          cost: estimate,
          createdAt: attempt.createdAt.toISOString(),
          completedAt: attempt.completedAt?.toISOString() ?? null,
        };
      },
    );
    return {
      conversation: { ...listItem(row, cost), origin: row.origin },
      messages,
      tools: row.toolInvocations.map((tool) => ({
        id: tool.id,
        name: tool.name,
        status: tool.status,
        error: tool.error,
        createdAt: tool.createdAt.toISOString(),
        completedAt: tool.completedAt?.toISOString() ?? null,
      })),
      modelUsage,
      voiceSessions,
      imageAttempts,
      windows: [
        ...new Map(
          [...row.windowPhotos, ...reusedWindows].map((photo) => [
            photo.id,
            photo,
          ]),
        ).values(),
      ].map((photo) => ({
        id: photo.id,
        title: photo.title,
        width: photo.width,
        height: photo.height,
        available: !photo.deletedAt && photo.uploadStatus === "ready",
        deletable: photo.conversationId === id && !photo.deletedAt,
      })),
      visualizations: row.visualizationJobs.map((job) => ({
        id: job.id,
        windowTitle: job.windowTitle,
        productTitle: job.productTitle,
        width: job.width,
        height: job.height,
        status: job.status,
        error: job.error,
        available:
          job.status === "completed" &&
          !!job.resultKey &&
          !job.deletedAt,
        deleted: !!job.deletedAt,
      })),
      usage: await usageSummary(transaction, shop, id),
      cost,
    };
  });
}
