import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { conversationTimeline, readPhotoPickerOwners } from "../conversations/transcript.server";
import {
  emptyCostSummary,
  estimateModelUsage,
  estimateVoiceUsage,
} from "../pricing/estimate.server";
import { MODEL_PRICES } from "../pricing/rates.server";
import {
  estimateImageUsage,
  parseImageRateSnapshot,
} from "../pricing/image-estimate.server";
import { customerContentCutoff, unexpiredMedia, unexpiredPreview } from "../retention/cutoff.server";
import {
  getConversationCostSummaries,
  getShopCostSummary,
} from "./costs.server";
import { inspectionPageSize, inspectionSections, maxInspectionPage } from "./contracts";
import type {
  InspectionPages,
  InspectionSection,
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
  requested: InspectionPages = {},
): Promise<ConversationInspection | null> {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  )
    return null;
  for (const section of inspectionSections) {
    const page = requested[section] ?? 1;
    if (!Number.isSafeInteger(page) || page < 1 || page > maxInspectionPage)
      throw new RangeError("Invalid inspection page.");
  }

  const row = await prisma.conversation.findFirst({
    where: { id, shop },
    select: { ...conversationSummary, origin: true, galleryOwnerId: true },
  });
  if (!row) return null;
  const cutoff = customerContentCutoff();
  const contentExpired = row.createdAt <= cutoff;

  // Direct findMany queries apply the limits in SQL. Each query rechecks the shop.
  const scope = { conversationId: id, conversation: { shop } };
  const take = inspectionPageSize + 1;
  const start = ((requested.transcript ?? 1) - 1) * inspectionPageSize;
  const end = start + inspectionPageSize;
  const transcriptWhere = { ...scope, sequence: { gte: start } };
  const receiptPage = (section: InspectionSection) => ({
    where: scope,
    orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }],
    skip: ((requested[section] ?? 1) - 1) * inspectionPageSize,
    take,
  });
  const [text, captions, tools, calls, voices, attempts, usage, costs] =
    await Promise.all([
      contentExpired ? [] : prisma.conversationMessage.findMany({
        where: transcriptWhere,
        orderBy: { sequence: "asc" },
        take,
      }),
      contentExpired ? [] : prisma.voiceTranscript.findMany({
        where: transcriptWhere,
        orderBy: { sequence: "asc" },
        take,
      }),
      prisma.toolInvocation.findMany({
        ...receiptPage("tools"),
        select: {
          id: true,
          name: true,
          status: true,
          createdAt: true,
          completedAt: true,
          error: !contentExpired,
        },
      }),
      prisma.modelUsage.findMany({
        ...receiptPage("model"),
        select: {
          ...modelCostFields,
          assistantId: true,
          status: true,
          reasoningTokens: true,
          totalTokens: true,
          completedAt: true,
        },
      }),
      prisma.voiceSession.findMany({
        ...receiptPage("voice"),
        select: {
          ...voiceCostFields,
          status: true,
          closedAt: true,
          error: !contentExpired,
        },
      }),
      prisma.imageGenerationAttempt.findMany({
        ...receiptPage("images"),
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
      }),
      usageSummary(prisma, shop, id),
      getConversationCostSummaries(shop, [id]),
    ]);
  const cost = costs.get(id) ?? emptyCostSummary();
  const pageText = text.filter(({ sequence }) => sequence < end);
  const messages = conversationTimeline({
    origin: row.origin,
    messages: pageText,
    voiceTranscripts: captions.filter(({ sequence }) => sequence < end),
    toolInvocations: await readPhotoPickerOwners(
      id,
      prisma,
      pageText,
      row.origin,
    ),
  });

  const windowIds = new Set<string>();
  const jobIds = new Set<string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "media") continue;
      if (part.kind === "window" || part.kind === "renamed")
        windowIds.add(part.windowId);
      if (part.kind === "windows")
        for (const windowId of part.windowIds) windowIds.add(windowId);
      if ("jobId" in part) jobIds.add(part.jobId);
    }
  }
  const [windows, jobs] = await Promise.all([
    windowIds.size
      ? prisma.windowPhoto.findMany({
          where: {
            id: { in: [...windowIds] },
            owner: { shop },
            ...unexpiredMedia(cutoff),
            OR: [
              { conversationId: id },
              ...(row.galleryOwnerId ? [{ ownerId: row.galleryOwnerId }] : []),
            ],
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
      : [],
    jobIds.size
      ? prisma.visualizationJob.findMany({
          where: {
            ...scope,
            id: { in: [...jobIds] },
            ...unexpiredPreview(cutoff),
          },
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
        })
      : [],
  ]);
  const retainedWindowIds = new Set(windows.map(({ id }) => id));
  // Transcript media parts can hold a copy of the item's earlier title.
  const retainedMessages = messages.map((message) => ({
    ...message,
    parts: message.parts.filter((part) =>
      part.type !== "media" || !("windowId" in part) || retainedWindowIds.has(part.windowId),
    ),
  })).filter((message) => message.parts.length > 0 || message.status === "failed");
  const moreTranscript = Math.min(
    text.find(({ sequence }) => sequence >= end)?.sequence ?? Infinity,
    captions.find(({ sequence }) => sequence >= end)?.sequence ?? Infinity,
  );
  function receiptNavigation(
    section: InspectionSection,
    rows: readonly unknown[],
  ) {
    const page = requested[section] ?? 1;
    return { page, next: rows.length > inspectionPageSize ? page + 1 : null };
  }
  const modelUsage = calls.slice(0, inspectionPageSize).map((usage) => {
    const estimate = estimateModelUsage(usage);
    return {
      ...usage,
      cost: estimate,
      createdAt: usage.createdAt.toISOString(),
      completedAt: usage.completedAt?.toISOString() ?? null,
    };
  });
  const voiceSessions = voices.slice(0, inspectionPageSize).map((voice) => {
    const estimate = estimateVoiceUsage(voice);
    return {
      ...voice,
      error: voice.error ?? null,
      cost: estimate,
      createdAt: voice.createdAt.toISOString(),
      closedAt: voice.closedAt?.toISOString() ?? null,
    };
  });
  const imageAttempts = attempts
    .slice(0, inspectionPageSize)
    .map(({ rateSnapshotJson, usageValid, ...attempt }) => {
      const estimate = estimateImageUsage(
        { ...attempt, usageValid },
        parseImageRateSnapshot(rateSnapshotJson),
      );
      return {
        ...attempt,
        cost: estimate,
        createdAt: attempt.createdAt.toISOString(),
        completedAt: attempt.completedAt?.toISOString() ?? null,
      };
    });
  return {
    conversation: { ...listItem(row, cost), origin: row.origin },
    contentExpired,
    galleryLinked: Boolean(row.galleryOwnerId),
    messages: retainedMessages,
    tools: tools.slice(0, inspectionPageSize).map((tool) => ({
      id: tool.id,
      name: tool.name,
      status: tool.status,
      error: tool.error ?? null,
      createdAt: tool.createdAt.toISOString(),
      completedAt: tool.completedAt?.toISOString() ?? null,
    })),
    modelUsage,
    voiceSessions,
    imageAttempts,
    windows: windows.map((photo) => ({
      id: photo.id,
      title: photo.title,
      width: photo.width,
      height: photo.height,
      available: !photo.deletedAt && photo.uploadStatus === "ready",
      deletable: photo.conversationId === id && !photo.deletedAt,
    })),
    visualizations: jobs.map((job) => ({
      id: job.id,
      windowTitle: job.windowTitle,
      productTitle: job.productTitle,
      width: job.width,
      height: job.height,
      status: job.status,
      error: job.error,
      available:
        job.status === "completed" && !!job.resultKey && !job.deletedAt,
      deleted: !!job.deletedAt,
    })),
    pages: {
      transcript: {
        page: requested.transcript ?? 1,
        next: Number.isFinite(moreTranscript)
          ? Math.floor(moreTranscript / inspectionPageSize) + 1
          : null,
      },
      tools: receiptNavigation("tools", tools),
      model: receiptNavigation("model", calls),
      voice: receiptNavigation("voice", voices),
      images: receiptNavigation("images", attempts),
    },
    usage,
    cost,
  };
}
