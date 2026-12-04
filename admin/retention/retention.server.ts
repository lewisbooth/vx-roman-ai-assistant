import { Prisma } from "@prisma/client";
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
const RETRY_MINUTES = 2;
const REPORT_INTERVAL_MS = 5 * 60_000;
type Kind = "chat" | "photo" | "preview";
type Progress = "done" | "more" | "waiting";
const ACTIVE_VOICE = ["starting", "active"];

async function purgeConversation(tx: Prisma.TransactionClient, id: string, cutoff: Date, now: Date): Promise<Progress> {
  const chat = await tx.conversation.findFirst({
    where: { id, createdAt: { lte: cutoff }, customerContentPurgedAt: null },
    select: {
      status: true, credentialExpiresAt: true, memoJson: true, memoThroughSequence: true, updatedAt: true,
      pendingRequestId: true, pendingTurnExpiresAt: true, selectedWindowPhotoId: true,
    },
  });
  if (!chat) return "done";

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
  if ([messages, tools, captions, calls, drafts, measurementReceipts, commands].some(count => count >= ROWS_PER_CHAT)) return "more";
  if (await tx.voiceSession.findFirst({
    where: { conversationId: id, status: { in: ACTIVE_VOICE } },
    select: { id: true },
  })) return "waiting";
  await tx.conversation.update({
    where: { id },
    data: { customerContentPurgedAt: now, updatedAt: chat.updatedAt },
  });
  return "done";
}

async function purgePreview(tx: Prisma.TransactionClient, id: string, cutoff: Date, now: Date): Promise<Progress> {
  const due = { id, customerContentPurgedAt: null, OR: [
    { createdAt: { lte: cutoff } }, { window: { createdAt: { lte: cutoff } } },
  ] };
  // Preparation can be cancelled. Dispatched jobs keep their reservation until settlement.
  await tx.visualizationJob.updateMany({
    where: { ...due, status: { in: PREPARATION_JOB_STATUSES } },
    data: { status: "cancelled", completedAt: now, reservedBytes: 0 },
  });
  await tx.visualizationJob.updateMany({ where: { ...due, deletedAt: null }, data: { deletedAt: now } });
  const scrubbed = await tx.visualizationJob.updateMany({
    where: { ...due, status: { notIn: ACTIVE_JOB_STATUSES } },
    data: {
      customerContentPurgedAt: now, windowTitle: "", productTitle: "",
      productJson: "{}", referencesJson: "[]", targetDescription: null,
      error: null, claimClientId: null, claimTokenHash: null, claimExpiresAt: null,
      requestHash: "0".repeat(64),
    },
  });
  if (scrubbed.count) return "done";
  return await tx.visualizationJob.count({ where: due }) ? "waiting" : "done";
}

async function purgePhoto(tx: Prisma.TransactionClient, id: string, cutoff: Date, now: Date): Promise<Progress> {
  const due = { id, customerContentPurgedAt: null, createdAt: { lte: cutoff } };
  await tx.windowPhoto.updateMany({ where: { ...due, deletedAt: null }, data: { deletedAt: now } });
  await tx.conversation.updateMany({
    where: { selectedWindowPhotoId: id }, data: { selectedWindowPhotoId: null, revision: { increment: 1 } },
  });
  const scrubbed = await tx.windowPhoto.updateMany({
    where: { ...due, uploadStatus: { not: "saving" }, jobs: { none: { customerContentPurgedAt: null } } },
    data: {
      customerContentPurgedAt: now, title: "", requestHash: "0".repeat(64),
      analysisJson: null, analysisStatus: null, analysisLeaseExpiresAt: null,
    },
  });
  if (scrubbed.count) return "done";
  return await tx.windowPhoto.count({ where: due }) ? "waiting" : "done";
}

function overdueHeads(kind: Kind, cutoff: Date) {
  if (kind === "chat") return Prisma.sql`SELECT id, createdAt FROM dbo.Conversation
    WHERE customerContentPurgedAt IS NULL AND createdAt <= ${cutoff}`;
  if (kind === "photo") return Prisma.sql`SELECT id, createdAt FROM dbo.WindowPhoto
    WHERE customerContentPurgedAt IS NULL AND createdAt <= ${cutoff}`;
  // Keep each age lookup indexed. A newer preview also expires with its source.
  return Prisma.sql`SELECT j.id, CASE WHEN p.createdAt < j.createdAt THEN p.createdAt ELSE j.createdAt END AS createdAt
    FROM dbo.VisualizationJob j JOIN dbo.WindowPhoto p ON p.id = j.windowId
    WHERE j.customerContentPurgedAt IS NULL AND j.createdAt <= ${cutoff}
    UNION ALL
    SELECT j.id, p.createdAt FROM dbo.WindowPhoto p JOIN dbo.VisualizationJob j ON j.windowId = p.id
    WHERE p.customerContentPurgedAt IS NULL AND p.createdAt <= ${cutoff}
      AND j.customerContentPurgedAt IS NULL AND j.createdAt > ${cutoff}`;
}

/** Includes in-flight and deferred items. Only aggregate ages leave the worker. */
export async function readRetentionLag() {
  const cutoff = customerContentCutoff(await mediaSqlNow());
  const oldest = (kind: Kind) => Prisma.sql`(SELECT MIN(createdAt) FROM (${overdueHeads(kind, cutoff)}) items)`;
  const [row] = await prisma.$queryRaw<{ chat: Date | null; photo: Date | null; preview: Date | null }[]>`
    SELECT ${oldest("chat")} AS chat, ${oldest("photo")} AS photo, ${oldest("preview")} AS preview`;
  const age = (date: Date | null) => date === null ? null : Math.floor((cutoff.getTime() - date.getTime()) / 1000);
  return { chat: age(row.chat), photo: age(row.photo), preview: age(row.preview) };
}

async function purgeBatch(kind: Kind, cutoff: Date, now: Date) {
  const limit = kind === "chat" ? HEADS_PER_PASS : MEDIA_PER_PASS;
  const purge = { chat: purgeConversation, photo: purgePhoto, preview: purgePreview }[kind];
  // Commit the retry time before touching customer content. A failed transaction
  // or a stopped replica leaves the item deferred, and later items can proceed.
  const claims = await prisma.$queryRaw<{ recordId: string; retryAfter: Date }[]>`
    MERGE dbo.CustomerContentRetentionRetry WITH (HOLDLOCK) AS target
    USING (
      SELECT TOP (${limit}) item.id FROM (${overdueHeads(kind, cutoff)}) item
      LEFT JOIN dbo.CustomerContentRetentionRetry r ON r.kind = ${kind} AND r.recordId = item.id
      WHERE r.retryAfter IS NULL OR r.retryAfter <= ${now}
      ORDER BY CASE WHEN r.retryAfter IS NULL THEN DATEDIFF_BIG(MILLISECOND, item.createdAt, ${cutoff})
                    ELSE DATEDIFF_BIG(MILLISECOND, r.retryAfter, ${now}) END DESC,
               item.createdAt, item.id
    ) AS available ON target.kind = ${kind} AND target.recordId = available.id
    WHEN MATCHED AND target.retryAfter <= ${now} THEN
      UPDATE SET retryAfter = DATEADD(MINUTE, ${RETRY_MINUTES}, CAST(SYSUTCDATETIME() AS DATETIME2(3)))
    WHEN NOT MATCHED THEN INSERT (kind, recordId, retryAfter)
      VALUES (${kind}, available.id, DATEADD(MINUTE, ${RETRY_MINUTES}, CAST(SYSUTCDATETIME() AS DATETIME2(3))))
    OUTPUT inserted.recordId, inserted.retryAfter;`;
  let backlog = claims.length === limit;
  let failures = 0;
  for (const { recordId, retryAfter } of claims) {
    try {
      const work = async (tx: Prisma.TransactionClient) => {
        const progress = await purge(tx, recordId, cutoff, now);
        if (progress === "done") {
          // Clear even a newer claim. No retry is needed after the head is scrubbed.
          await tx.customerContentRetentionRetry.deleteMany({ where: { kind, recordId } });
        } else if (progress === "more") {
          // A long chat yields its place after each chunk and can resume immediately.
          await tx.customerContentRetentionRetry.updateMany({ where: { kind, recordId, retryAfter }, data: { retryAfter: now } });
        }
        return progress;
      };
      const progress = kind === "chat" ? await withConversationWrite(recordId, work) : await withGalleryWrite(work);
      if (progress === "more") backlog = true;
    } catch {
      failures++;
    }
  }
  if (failures) console.warn(JSON.stringify({ event: "retention_items_deferred", kind, count: failures }));
  return backlog;
}

/** Read-time expiry is independent of physical cleanup and its retry schedule. */
export async function purgeExpiredCustomerContent() {
  const now = await mediaSqlNow();
  const cutoff = customerContentCutoff(now);
  let backlog = false;
  // Previews run before originals so most originals can finish in the same pass.
  for (const kind of ["chat", "preview", "photo"] as const) {
    try {
      if (await purgeBatch(kind, cutoff, now)) backlog = true;
    } catch {
      console.warn(JSON.stringify({ event: "retention_batch_unavailable", kind }));
    }
  }
  return backlog;
}

let started = false;
export function startCustomerRetention() {
  if (started) return;
  started = true;
  let nextReport = 0;
  const run = async () => {
    let backlog = false;
    try {
      backlog = await purgeExpiredCustomerContent();
      if (Date.now() >= nextReport) {
        nextReport = Date.now() + REPORT_INTERVAL_MS;
        console.info(JSON.stringify({ event: "retention_oldest_overdue_seconds", ...await readRetentionLag() }));
      }
    } catch {
      console.error("[Roman] Customer content retention sweep will be retried.");
    } finally {
      setTimeout(run, backlog ? BACKLOG_INTERVAL_MS : IDLE_INTERVAL_MS).unref();
    }
  };
  void run();
}
