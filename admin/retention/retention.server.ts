import type { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { withConversationWrite } from "../conversations/transaction.server";
import { mediaSqlNow } from "../visualizations/clock.server";
import { withGalleryWrite } from "../visualizations/repository.server";
import { ACTIVE_JOB_STATUSES, PREPARATION_JOB_STATUSES } from "../visualizations/retained-preview.server.mjs";
import { customerContentCutoff } from "./cutoff.server";

const HEADS_PER_PASS = 12;
const ROWS_PER_CHAT = 100;
const MEDIA_PER_PASS = 40;
const IDLE_INTERVAL_MS = 30_000;
const BACKLOG_INTERVAL_MS = 1_000;
const BULK_ORDER = [{ createdAt: "asc" }, { id: "asc" }] as const;
const ACTIVE_VOICE = ["starting", "active"];

async function purgeConversation(id: string, cutoff: Date, now: Date) {
  return withConversationWrite(id, async (tx) => {
    const chat = await tx.conversation.findFirst({
      where: { id, createdAt: { lte: cutoff }, customerContentPurgedAt: null },
      select: {
        status: true, credentialExpiresAt: true, memoJson: true, memoThroughSequence: true, updatedAt: true,
        pendingRequestId: true, pendingTurnExpiresAt: true, selectedWindowPhotoId: true,
      },
    });
    if (!chat) return false;

    // Fence the reply runner, voice sideband and browser claims before clearing
    // any content. An interrupted sweep will resume at the first unpurged row.
    if (chat.status !== "ended" || chat.credentialExpiresAt > now ||
        chat.memoJson !== "{}" || chat.memoThroughSequence !== -1 || chat.pendingRequestId || chat.pendingTurnExpiresAt || chat.selectedWindowPhotoId) {
      await tx.conversation.update({
        where: { id },
        data: {
          status: "ended", credentialExpiresAt: chat.credentialExpiresAt > now ? now : chat.credentialExpiresAt,
          pendingRequestId: null, pendingTurnExpiresAt: null, selectedWindowPhotoId: null,
          memoJson: "{}", memoThroughSequence: -1, revision: { increment: 1 }, updatedAt: chat.updatedAt,
        },
      });
    }
    await tx.voiceSession.updateMany({
      where: { conversationId: id, status: { in: ACTIVE_VOICE }, leaseExpiresAt: { gt: now } },
      data: { leaseExpiresAt: now },
    });

    // Keep receipt parent IDs, timestamps and original activity metadata.
    // Setting a marker also makes this bounded work for unusually large chats.
    const messages = await tx.$executeRaw`
      UPDATE TOP (${ROWS_PER_CHAT}) [dbo].[ConversationMessage]
      SET [partsJson] = N'[]', [error] = NULL, [streamStateJson] = NULL, [customerContentPurgedAt] = ${now},
        [status] = CASE WHEN [status] = N'pending' THEN N'failed' ELSE [status] END,
        [completedAt] = CASE WHEN [status] = N'pending' THEN COALESCE([completedAt], ${now}) ELSE [completedAt] END
      WHERE [conversationId] = ${id} AND [customerContentPurgedAt] IS NULL`;
    const tools = await tx.$executeRaw`
      UPDATE TOP (${ROWS_PER_CHAT}) [dbo].[ToolInvocation]
      SET [resultJson] = CASE
          WHEN [name] IN (N'add_to_cart', N'add_sample_to_cart') AND [status] = N'complete' AND [error] IS NULL
            AND CONCAT(JSON_VALUE(CASE WHEN ISJSON([resultJson]) = 1
                  THEN [resultJson] ELSE N'{}' END, '$.status'), N'|') = N'added|'
          THEN N'{"status":"added"}' ELSE NULL END,
        [argumentsJson] = N'{}', [productIdsJson] = NULL, [deliveryJson] = NULL,
        [claimClientId] = NULL, [claimTokenHash] = NULL, [error] = NULL, [customerContentPurgedAt] = ${now}
      WHERE [conversationId] = ${id} AND [customerContentPurgedAt] IS NULL`;
    const captions = await tx.$executeRaw`
      UPDATE TOP (${ROWS_PER_CHAT}) [dbo].[VoiceTranscript]
      SET [text] = N'', [customerContentPurgedAt] = ${now}
      WHERE [conversationId] = ${id} AND [customerContentPurgedAt] IS NULL`;
    const calls = await tx.$executeRaw`
      UPDATE TOP (${ROWS_PER_CHAT}) [dbo].[VoiceSession]
      SET [error] = NULL, [customerContentPurgedAt] = ${now}
      WHERE [conversationId] = ${id} AND [customerContentPurgedAt] IS NULL
        AND [status] NOT IN (N'starting', N'active')`;

    const drafts = await tx.$executeRaw`
      DELETE TOP (${ROWS_PER_CHAT}) FROM [dbo].[MeasurementDraft] WHERE [conversationId] = ${id}`;
    const measurementReceipts = await tx.$executeRaw`
      DELETE TOP (${ROWS_PER_CHAT}) FROM [dbo].[MeasurementWriteReceipt] WHERE [conversationId] = ${id}`;
    await tx.conversationContext.deleteMany({ where: { conversationId: id } });

    // Voice commands normally expire independently within seconds. Delete any
    // remaining customer-supplied command payload here as part of the same sweep.
    const commands = await tx.$executeRaw`
      DELETE TOP (${ROWS_PER_CHAT}) FROM [dbo].[VoiceCommand]
      WHERE EXISTS (SELECT 1 FROM [dbo].[VoiceSession] v
        WHERE v.[id] = [VoiceCommand].[voiceId] AND v.[conversationId] = ${id})`;
    if ([messages, tools, captions, calls, drafts, measurementReceipts, commands].some(count => count >= ROWS_PER_CHAT)) return true;
    if (await tx.voiceSession.findFirst({
      where: { conversationId: id, status: { in: ACTIVE_VOICE } },
      select: { id: true },
    })) return true;
    await tx.conversation.update({
      where: { id },
      data: { customerContentPurgedAt: now, updatedAt: chat.updatedAt },
    });
    return false;
  });
}

async function purgePreviewContent(tx: Prisma.TransactionClient, where: Prisma.VisualizationJobWhereInput, now: Date) {
  const candidates = await tx.visualizationJob.findMany({
    where: { ...where, customerContentPurgedAt: null },
    orderBy: [...BULK_ORDER], select: { id: true },
    take: MEDIA_PER_PASS,
  });
  if (!candidates.length) return 0;
  const ids = candidates.map(({ id }) => id);
  // Preparation can be cancelled immediately. Dispatched jobs keep their
  // status and bytes reservation until the result writer settles or expires.
  await tx.visualizationJob.updateMany({
    where: { id: { in: ids }, status: { in: PREPARATION_JOB_STATUSES } },
    data: { status: "cancelled", completedAt: now, reservedBytes: 0 },
  });
  await tx.visualizationJob.updateMany({
    where: { id: { in: ids }, deletedAt: null },
    data: { deletedAt: now },
  });
  await tx.visualizationJob.updateMany({
    where: { id: { in: ids }, status: { notIn: ACTIVE_JOB_STATUSES } },
    data: {
      customerContentPurgedAt: now, windowTitle: "", productTitle: "",
      productJson: "{}", referencesJson: "[]", targetDescription: null,
      error: null, claimClientId: null, claimTokenHash: null, claimExpiresAt: null,
      requestHash: "0".repeat(64),
    },
  });
  return candidates.length;
}

async function purgeGalleryContent(cutoff: Date, now: Date) {
  const due = { createdAt: { lte: cutoff }, customerContentPurgedAt: null };
  const [photoCandidates, previewDue] = await Promise.all([
    prisma.windowPhoto.findMany({ where: due, orderBy: [...BULK_ORDER], select: { id: true }, take: MEDIA_PER_PASS }),
    prisma.visualizationJob.findFirst({ where: due, select: { id: true } }),
  ]);
  if (!photoCandidates.length && !previewDue) return false;

  await withGalleryWrite(async (tx) => {
    const photoIds = photoCandidates.map(({ id }) => id);
    if (previewDue) await purgePreviewContent(tx, due, now);
    if (!photoIds.length) return;

    // Once the original expires all dependent comparisons become hidden.
    // Cleanup can drop the original as soon as the last associated job yields
    // its reference; interrupted removals use the normal Blob retry schedule.
    await purgePreviewContent(tx, { windowId: { in: photoIds } }, now);
    await tx.windowPhoto.updateMany({
      where: { id: { in: photoIds }, deletedAt: null },
      data: { deletedAt: now },
    });
    await tx.windowPhoto.updateMany({
      where: {
        ...due, id: { in: photoIds }, uploadStatus: { not: "saving" },
        jobs: { none: { customerContentPurgedAt: null } },
      },
      data: {
        customerContentPurgedAt: now, title: "", requestHash: "0".repeat(64),
        analysisJson: null, analysisStatus: null, analysisLeaseExpiresAt: null,
      },
    });
    await tx.conversation.updateMany({
      where: { selectedWindowPhotoId: { in: photoIds } },
      data: { selectedWindowPhotoId: null, revision: { increment: 1 } },
    });
  });
  return true;
}

/** Age enforcement uses SQL UTC. Each replica's pass is bounded and retryable. */
export async function purgeExpiredCustomerContent() {
  const now = await mediaSqlNow();
  const cutoff = customerContentCutoff(now);
  const chats = await prisma.conversation.findMany({
    where: { createdAt: { lte: cutoff }, customerContentPurgedAt: null },
    orderBy: [...BULK_ORDER], select: { id: true }, take: HEADS_PER_PASS,
  });
  const mediaBacklog = await purgeGalleryContent(cutoff, now);
  let chatBacklog = chats.length === HEADS_PER_PASS;
  for (const { id } of chats) {
    if (await purgeConversation(id, cutoff, now)) chatBacklog = true;
  }
  return mediaBacklog || chatBacklog;
}

let started = false;
export function startCustomerRetention() {
  if (started) return;
  started = true;
  const run = async () => {
    let backlog = false;
    try {
      backlog = await purgeExpiredCustomerContent();
    } catch {
      console.error("[Roman] Customer content retention sweep will be retried.");
    } finally {
      setTimeout(run, backlog ? BACKLOG_INTERVAL_MS : IDLE_INTERVAL_MS).unref();
    }
  };
  void run();
}
