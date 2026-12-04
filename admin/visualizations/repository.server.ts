import { createHash, randomUUID } from "node:crypto";
import { Prisma, type VisualizationJob } from "@prisma/client";
import prisma from "../db.server";
import { ConversationError, prismaWriteConflictCode } from "../conversations/errors.server";
import { lockConversationWrite } from "../conversations/transaction.server";
import { customerContentCutoff, unexpiredMedia, unexpiredPreview } from "../retention/cutoff.server";
import { lockSqlResource } from "../sql-lock.server";
import type { GalleryIdentity } from "./auth.server";
import { readAsset, removeAsset, writeAsset } from "./storage.server";
import { ACTIVE_JOB_STATUSES, PREPARATION_JOB_STATUSES, retainedPreviewWhere } from "./retained-preview.server.mjs";
import { mediaSqlNow } from "./clock.server";
import { mediaRequestDiagnostics } from "./diagnostics.server";
import {
  MAX_GALLERY_BYTES,
  MAX_STORE_BYTES,
  MEDIA_CONSENT_VERSION,
  PREPARATION_TIMEOUT_NOTICE,
  visualizationsEnabled,
} from "./config.server";
import { ImageValidationError, normalizeRoomPhoto } from "./image.server";
import { kickRoomAnalysis } from "./analysis.server";
import { assertTurnQuota, checkTurnAdmission } from "../quota/repository.server";
import { photoDto } from "./photo-metadata.server";
import { ROOM_ANALYSIS_VERSION } from "../prompts/room-analysis.server";
import { parseProductPath } from "../../shared/product-path";
import {
  MAX_GALLERY_PHOTOS,
  isMediaId,
  isMediaPart,
  windowTitle,
  type GallerySnapshot,
  type MediaPart,
  type VisualizationJobDto,
} from "../../shared/visualizations";

export const requestHash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function hasExpiredPreparation(job: Pick<VisualizationJob, "status" | "deadlineAt">) {
  return PREPARATION_JOB_STATUSES.includes(job.status) && job.deadlineAt.getTime() <= Date.now();
}
export function jobDto(job: VisualizationJob): VisualizationJobDto {
  // Customers see the deadline immediately, without making a read persist it.
  const expired = hasExpiredPreparation(job);
  return {
    id: job.id,
    windowId: job.windowId,
    windowTitle: job.windowTitle,
    productPath: job.productPath,
    productTitle: job.productTitle,
    status: expired ? "failed" : job.status as VisualizationJobDto["status"],
    width: job.width,
    height: job.height,
    createdAt: job.createdAt.toISOString(),
    startedAt: job.startedAt?.toISOString() ?? null,
    completedAt: job.completedAt?.toISOString() ?? (expired ? job.deadlineAt.toISOString() : null),
    error: expired ? PREPARATION_TIMEOUT_NOTICE : job.error,
    resultAvailable:
      job.status === "completed" && !!job.resultKey && !job.deletedAt,
  };
}
const notFound = () =>
  new ConversationError(404, "This image is no longer available.");

// Only Gallery mutations share this lock. The global storage and active-job
// limits need one reservation decision across owners, and media deletion must
// not race a selection, new reference or result publication. Keep provider and
// file I/O outside this transaction. A deadlock victim can retry only its DB work.
export type GalleryWriteStage = "gallery_transaction" | "gallery_lock" | "gallery_work" | "gallery_commit";
export async function withGalleryWrite<T>(
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  onStage?: (stage: GalleryWriteStage) => void,
) {
  const run = () => {
    onStage?.("gallery_transaction");
    return prisma.$transaction(async (tx) => {
      onStage?.("gallery_lock");
      await lockSqlResource(tx, "RomanGalleryCapacity");
      onStage?.("gallery_work");
      const result = await work(tx);
      onStage?.("gallery_commit");
      return result;
    });
  };
  try {
    return await run();
  } catch (error) {
    if (!prismaWriteConflictCode(error)) throw error;
    return run();
  }
}

export async function activeGalleryConversation(
  tx: Prisma.TransactionClient,
  id: string,
  ownerId: string,
  shop?: string,
) {
  // Hold the chat row through the media admission, so End Chat cannot commit
  // between checking the active conversation and accepting the new media.
  const [conversation] = await tx.$queryRaw<{ id: string; selectedWindowPhotoId: string | null }[]>`
    SELECT [id], [selectedWindowPhotoId] FROM [dbo].[Conversation] WITH (UPDLOCK, ROWLOCK)
    WHERE [id] = ${id} AND [galleryOwnerId] = ${ownerId} AND [status] = N'active'
      AND [createdAt] > ${customerContentCutoff()}
      AND EXISTS (SELECT 1 FROM [dbo].[GalleryOwner] WHERE [id] = ${ownerId} AND [revokedAt] IS NULL)
      ${shop === undefined ? Prisma.empty : Prisma.sql`AND [shop] = ${shop}`}
  `;
  return conversation;
}

export async function ownedPhoto(
  ownerId: string,
  id: string,
  transaction: Prisma.TransactionClient = prisma,
) {
  const photo = isMediaId(id)
    ? await transaction.windowPhoto.findFirst({
        where: { id, ownerId, deletedAt: null, uploadStatus: "ready", ...unexpiredMedia() },
      })
    : null;
  if (!photo) throw notFound();
  return photo;
}
export async function mediaEvent(
  transaction: Prisma.TransactionClient,
  conversationId: string,
  part: MediaPart,
  eventId: string = randomUUID(),
  createdAt?: Date,
) {
  const exists = await transaction.conversationMessage.findUnique({
    where: { id: eventId },
  });
  if (exists) return;
  const changed = await transaction.conversation.updateMany({
    where: { id: conversationId, customerContentPurgedAt: null, createdAt: { gt: customerContentCutoff() } },
    data: { nextSequence: { increment: 1 }, revision: { increment: 1 } },
  });
  if (!changed.count) return;
  const conversation = await transaction.conversation.findUniqueOrThrow({
    where: { id: conversationId },
    select: { nextSequence: true },
  });
  await transaction.conversationMessage.create({
    data: {
      id: eventId,
      createdAt,
      requestId: eventId,
      conversationId,
      sequence: conversation.nextSequence - 1,
      role: "context",
      status: "complete",
      partsJson: JSON.stringify([part]),
      completedAt: new Date(),
    },
  });
}
export async function selectWindow(
  ownerId: string,
  conversationId: string,
  windowId: string,
  namedTitle?: string,
  assertOwner?: (tx: Prisma.TransactionClient) => Promise<void>,
) {
  return withGalleryWrite(async (tx) => {
    await assertOwner?.(tx);
    const photo = await ownedPhoto(ownerId, windowId, tx);
    const conversation = await activeGalleryConversation(tx, conversationId, ownerId);
    if (!conversation)
      throw new ConversationError(
        409,
        "Start a chat before choosing this window.",
      );
    if (namedTitle !== undefined) {
      if (photo.title !== namedTitle)
        throw new ConversationError(409, "This image name changed. Check the current saved photos.");
      const others = await tx.windowPhoto.findMany({
        where: { ownerId, id: { not: photo.id }, uploadStatus: "ready", deletedAt: null, ...unexpiredMedia() },
        select: { title: true },
      });
      if (others.some(({ title }) => title.toLowerCase() === namedTitle.toLowerCase()))
        throw new ConversationError(409, "Several saved photos have that title. Show the photo picker.");
    }
    // Upload already selects its photo. Repeated selection acknowledgements
    // must not add another card or advance the conversation revision.
    if (conversation.selectedWindowPhotoId === photo.id) return photoDto(photo);
    await tx.conversation.update({
      where: { id: conversationId },
      data: { selectedWindowPhotoId: photo.id },
    });
    await mediaEvent(tx, conversationId, {
      type: "media",
      version: 1,
      kind: "window",
      windowId: photo.id,
      title: photo.title,
      customerIntent: namedTitle === undefined,
    });
    return photoDto(photo);
  });
}
function cursor(value?: string | null) {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      typeof parsed.date !== "string" ||
      !Number.isFinite(Date.parse(parsed.date)) ||
      !isMediaId(parsed.id)
    )
      throw new Error();
    return {
      OR: [
        { createdAt: { lt: new Date(parsed.date) } },
        { createdAt: new Date(parsed.date), id: { lt: parsed.id } },
      ],
    };
  } catch {
    throw new ConversationError(400, "Invalid gallery cursor.");
  }
}
function nextCursor<T extends { id: string; createdAt: Date }>(rows: T[]) {
  const last = rows[23];
  return rows.length > 24 && last
    ? Buffer.from(
        JSON.stringify({ date: last.createdAt.toISOString(), id: last.id }),
      ).toString("base64url")
    : null;
}
export async function gallerySnapshot(
  ownerId: string,
  windowsCursor?: string | null,
  jobsCursor?: string | null,
): Promise<GallerySnapshot> {
  const owner = await prisma.galleryOwner.findUniqueOrThrow({
    where: { id: ownerId },
    select: { shop: true },
  });
  const cutoff = customerContentCutoff();
  const photoAge = unexpiredMedia(cutoff);
  const previewAge = unexpiredPreview(cutoff);
  const [photos, jobs, livePhotos, liveJobs] = await Promise.all([
    prisma.windowPhoto.findMany({
      where: {
        ownerId,
        deletedAt: null,
        uploadStatus: "ready",
        ...photoAge,
        ...cursor(windowsCursor),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 25,
    }),
    prisma.visualizationJob.findMany({
      where: {
        ownerId,
        deletedAt: null,
        // Failed attempts remain available to chat by ID; Gallery doesn't display them.
        status: { not: "failed" },
        ...previewAge,
        ...cursor(jobsCursor),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 25,
    }),
    prisma.windowPhoto.findMany({ where: { ownerId, deletedAt: null, uploadStatus: "ready", ...photoAge }, select: { id: true }, take: MAX_GALLERY_PHOTOS }),
    prisma.visualizationJob.findMany({
      where: { ownerId, deletedAt: null, ...previewAge },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true },
      take: 501,
    }),
  ]);
  const visualizationInventoryComplete = liveJobs.length <= 500;
  let liveVisualizationIds = liveJobs.map(({ id }) => id);
  if (!visualizationInventoryComplete) {
    // All retained comparisons fit by design. Fill spare slots with recent receipts.
    const retained = await prisma.visualizationJob.findMany({
      where: { ownerId, ...retainedPreviewWhere, ...previewAge }, select: { id: true }, take: 500,
    });
    liveVisualizationIds = [...new Set([...retained.map(({ id }) => id), ...liveVisualizationIds])].slice(0, 500);
  }
  return {
    enabled: visualizationsEnabled(owner.shop),
    liveWindowIds: livePhotos.map((photo) => photo.id),
    liveVisualizationIds,
    visualizationInventoryComplete,
    windows: photos.slice(0, 24).map(photoDto),
    visualizations: jobs.slice(0, 24).map(jobDto),
    nextWindowsCursor: nextCursor(photos),
    nextVisualizationsCursor: nextCursor(jobs),
  };
}
/** Product media must include older previews without loading every Gallery page. */
export async function productVisualizations(ownerId: string, input: unknown) {
  let productPath: string;
  try { productPath = parseProductPath(input); }
  catch { throw new ConversationError(400, "Use a canonical /products/handle path."); }
  const jobs = await prisma.visualizationJob.findMany({
    where: {
      ownerId,
      productPath,
      ...unexpiredPreview(),
      status: "completed",
      resultKey: { not: null },
      deletedAt: null,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    // The existing owner quota bounds metadata; image bytes are fetched on view.
    take: 500,
  });
  return { productPath, visualizations: jobs.map(jobDto) };
}
export async function galleryCapacity(
  tx: Prisma.TransactionClient,
  owner: GalleryIdentity,
  extra: number,
) {
  // The service can hold 20 GiB even though each item fits a SQL int. Cast
  // before summing so storage checks still work beyond 2 GiB.
  const [totals] = await tx.$queryRaw<{ ownerBytes: bigint; storeBytes: bigint }[]>`
    SELECT COALESCE(SUM(CASE WHEN [ownerId] = ${owner.id} THEN [bytes] ELSE 0 END), 0) AS [ownerBytes],
           COALESCE(SUM([bytes]), 0) AS [storeBytes]
    FROM (
      SELECT [ownerId], CAST([bytes] AS bigint) AS [bytes]
        FROM [dbo].[WindowPhoto] WHERE [bytes] > 0
      UNION ALL
      SELECT [ownerId], CAST(COALESCE([resultBytes], 0) AS bigint) + [reservedBytes]
        FROM [dbo].[VisualizationJob] WHERE [resultBytes] > 0 OR [reservedBytes] > 0
    ) AS [media]
  `;
  const extraBytes = BigInt(extra);
  if (
    totals.ownerBytes + extraBytes > BigInt(MAX_GALLERY_BYTES) ||
    totals.storeBytes + extraBytes > BigInt(MAX_STORE_BYTES)
  )
    throw new ConversationError(
      429,
      "Your photo library is full. Delete an image before adding another.",
    );
}
export async function checkGalleryUploadAdmission(owner: GalleryIdentity, conversationId: string) {
  await checkTurnAdmission(conversationId);
  if (await prisma.windowPhoto.count({ where: { ownerId: owner.id, deletedAt: null } }) >= MAX_GALLERY_PHOTOS)
    throw new ConversationError(429, "Your window library is full. Delete a photo first.");
}

export async function saveWindow(
  owner: GalleryIdentity,
  conversationId: string,
  input: {
    requestId: string;
    title: string;
    consent: boolean;
    bytes: Buffer;
    contentType: string;
    signal?: AbortSignal;
  },
) {
  if (!visualizationsEnabled(owner.shop))
    throw new ConversationError(
      503,
      "Image uploads are currently unavailable.",
    );
  if (
    !isMediaId(input.requestId) ||
    input.consent !== true
  )
    throw new ConversationError(
      400,
      "A valid upload request and image consent are required.",
    );
  let title: string;
  try {
    title = windowTitle(input.title);
  } catch {
    throw new ConversationError(
      400,
      "Use a window name between 1 and 100 characters.",
    );
  }
  const uploadedHash = createHash("sha256").update(input.bytes).digest("hex");
  const hash = requestHash({
    title,
    sha256: uploadedHash,
    consent: MEDIA_CONSENT_VERSION,
  });
  // Already accepted request IDs retain their original fingerprint.
  const previousHash = (cleanup: boolean) => requestHash({
    title,
    cleanup,
    sha256: uploadedHash,
    consent: MEDIA_CONSENT_VERSION,
  });
  const matchesRequest = (stored: string) =>
    stored === hash || stored === previousHash(true) || stored === previousHash(false);
  const diagnostics = mediaRequestDiagnostics("gallery_upload", input.requestId);
  const existing = await prisma.windowPhoto.findUnique({
    where: {
      ownerId_requestId: { ownerId: owner.id, requestId: input.requestId },
    },
  }).catch(diagnostics.rethrow);
  if (existing) {
    if (existing.createdAt <= customerContentCutoff()) throw notFound();
    if (!matchesRequest(existing.requestHash))
      throw new ConversationError(
        409,
        "This upload request was already used for another photo.",
      );
    if (existing.uploadStatus !== "ready" || existing.deletedAt)
      throw new ConversationError(
        409,
        "This upload has not completed. Check its status before retrying.",
      );
    return photoDto(existing);
  }
  diagnostics.enter("normalize_upload");
  const { image } = await normalizeRoomPhoto(input.bytes, {
    contentType: input.contentType,
    signal: input.signal,
  }).catch((error: unknown) => {
    if (error instanceof ImageValidationError || input.signal?.aborted) throw error;
    return diagnostics.rethrow(error);
  });
  input.signal?.throwIfAborted();
  // The Blob deadline starts before SQL admission. Recovery leaves a minute for
  // an interrupted network request to settle before reclaiming its unique key.
  const writeDeadline = new Date(Date.now() + 60_000);
  const reserved = await withGalleryWrite(async (tx) => {
    const conversation = await activeGalleryConversation(tx, conversationId, owner.id, owner.shop);
    if (!conversation)
      throw new ConversationError(
        409,
        "Start a chat before saving this window.",
      );
    const duplicate = await tx.windowPhoto.findUnique({
      where: {
        ownerId_requestId: { ownerId: owner.id, requestId: input.requestId },
      },
    });
    if (duplicate) {
      if (duplicate.createdAt <= customerContentCutoff()) throw notFound();
      if (!matchesRequest(duplicate.requestHash))
        throw new ConversationError(
          409,
          "This upload request was already used for another photo.",
        );
      if (duplicate.uploadStatus !== "ready" || duplicate.deletedAt)
        throw new ConversationError(
          409,
          "This upload has not completed. Check its status before retrying.",
        );
      return { photo: duplicate, created: false };
    }
    // A new upload authorizes paid room analysis. Existing receipts stay readable.
    const admittedAt = await assertTurnQuota(tx, conversationId);
    await galleryCapacity(tx, owner, image.bytes.length);
    if (
      (await tx.windowPhoto.count({
        where: { ownerId: owner.id, deletedAt: null },
      })) >= MAX_GALLERY_PHOTOS
    )
      throw new ConversationError(
        429,
        "Your window library is full. Delete a photo first.",
      );
    const id = randomUUID();
    const photo = await tx.windowPhoto.create({
      data: {
        id,
        ownerId: owner.id,
        conversationId,
        requestId: input.requestId,
        createdAt: admittedAt,
        requestHash: hash,
        title,
        assetKey: `${id}.jpg`,
        uploadLeaseExpiresAt: new Date((await mediaSqlNow(tx)).getTime() + 120_000),
        sha256: image.sha256,
        width: image.width,
        height: image.height,
        bytes: image.bytes.length,
        consentVersion: MEDIA_CONSENT_VERSION,
        consentAt: new Date(),
      },
    });
    return { photo, created: true };
  }, (stage) => diagnostics.enter(`reserve_${stage}`)).catch(diagnostics.rethrow);
  const { photo } = reserved;
  if (!reserved.created) return photoDto(photo);
  try {
    diagnostics.enter("write_upload_blob");
    await writeAsset(image.bytes, photo.assetKey, writeDeadline);
    const saved = await withGalleryWrite(async (tx) => {
      const allowed = await tx.windowPhoto.updateMany({
        where: {
          id: photo.id, deletedAt: null, uploadStatus: "saving",
          uploadLeaseExpiresAt: { gt: await mediaSqlNow(tx) },
        },
        data: {
          uploadStatus: "ready",
          uploadLeaseExpiresAt: null,
          analysisStatus: "queued",
          analysisVersion: ROOM_ANALYSIS_VERSION,
          analysisQueuedAt: new Date(),
        },
      });
      if (!allowed.count) throw notFound();
      const ready = await tx.windowPhoto.findUniqueOrThrow({
        where: { id: photo.id },
      });
      await tx.conversation.updateMany({
        where: {
          id: conversationId,
          galleryOwnerId: owner.id,
          status: "active",
        },
        data: { selectedWindowPhotoId: photo.id },
      });
      await mediaEvent(
        tx,
        conversationId,
        {
          type: "media",
          version: 1,
          kind: "window",
          windowId: photo.id,
          title,
          customerIntent: true,
        },
        photo.id,
        photo.createdAt,
      );
      return ready;
    }, (stage) => diagnostics.enter(`publish_${stage}`));
    kickRoomAnalysis();
    return photoDto(saved);
  } catch (error) {
    diagnostics.report(error);
    // A lost commit acknowledgement is observed, never mistaken for permission
    // to remove a ready photo. An unavailable database leaves durable cleanup intent.
    const latest = await prisma.windowPhoto.findUnique({
      where: { id: photo.id },
    });
    if (latest && !latest.deletedAt && latest.uploadStatus === "ready") {
      kickRoomAnalysis();
      return photoDto(latest);
    }
    // A late successful writer may observe the recovery worker's failed row
    // after cleanup. Re-arm the durable byte count before touching Blob.
    const cleanup = await prisma.windowPhoto.updateMany({
      where: { id: photo.id, uploadStatus: { in: ["saving", "failed"] } },
      data: { uploadStatus: "failed", deletedAt: latest?.deletedAt ?? new Date(),
        uploadLeaseExpiresAt: null, bytes: photo.bytes },
    });
    if (!cleanup.count) throw error;
    await removeAsset(photo.assetKey);
    await prisma.windowPhoto.updateMany({
      where: { id: photo.id, deletedAt: { not: null }, uploadStatus: "failed" },
      data: { bytes: 0 },
    });
    throw error;
  }
}
export async function expireSavingUploads() {
  // A reservation has exactly one writer. Its photo ID and Blob key are never
  // reassigned, including on an idempotent retry of the same upload request.
  const now = await mediaSqlNow();
  await prisma.windowPhoto.updateMany({
    where: { uploadStatus: "saving", uploadLeaseExpiresAt: { lte: now } },
    data: { uploadStatus: "failed", deletedAt: now, uploadLeaseExpiresAt: null },
  });
}
export async function uploadStatus(ownerId: string, requestId: string) {
  const photo = await prisma.windowPhoto.findUnique({
    where: { ownerId_requestId: { ownerId, requestId } },
  });
  return !photo || photo.createdAt <= customerContentCutoff()
    ? { status: "not_found", window: null }
    : {
        status: photo.deletedAt ? "failed" : photo.uploadStatus,
        window:
          photo.uploadStatus === "ready" && !photo.deletedAt
            ? photoDto(photo)
            : null,
      };
}
export async function renameWindow(
  ownerId: string,
  id: string,
  titleInput: string,
  revision: number,
  toolContext?: { conversationId: string; assertOwner: (tx: Prisma.TransactionClient) => Promise<void> },
) {
  let title: string;
  try {
    title = windowTitle(titleInput);
  } catch {
    throw new ConversationError(
      400,
      "Use a window name between 1 and 100 characters.",
    );
  }
  if (!Number.isSafeInteger(revision) || revision < 1)
    throw new ConversationError(
      400,
      "The current window revision is required.",
    );
  const rename = () => prisma.$transaction(async (tx) => {
    await toolContext?.assertOwner(tx);
    const previous = await ownedPhoto(ownerId, id, tx);
    if (previous.revision !== revision)
      throw new ConversationError(
        409,
        "This window name changed in another tab. Refresh and try again.",
      );
    if (previous.title === title) return photoDto(previous);
    const conversationId = toolContext?.conversationId ?? previous.conversationId;
    if (!toolContext) await lockConversationWrite(tx, conversationId);
    const now = await mediaSqlNow(tx);
    // Revision one may still be settling its upload or analysis. Once a
    // title has been changed, allow a short quiet interval between writes.
    if (previous.revision > 1 && previous.updatedAt.getTime() > now.getTime() - 2_000)
      throw new ConversationError(429, "Wait a moment before renaming this window again.");

    const updated = await tx.windowPhoto.updateMany({
      where: {
        id, ownerId, revision, deletedAt: null, uploadStatus: "ready", owner: { revokedAt: null },
        createdAt: { gt: customerContentCutoff(now) },
      },
      data: { title, revision: { increment: 1 }, updatedAt: now },
    });
    if (!updated.count)
      throw new ConversationError(409, "This window changed. Refresh and try again.");

    // Only the chat that requested the change needs a live metadata refresh.
    // Keep one notification for this photo in that chat, even after repeated renames.
    const conversation = await tx.conversation.findFirst({
      where: { id: conversationId, galleryOwnerId: ownerId, createdAt: { gt: customerContentCutoff(now) } },
      select: { nextSequence: true },
    });
    if (conversation) {
      const eventId = `window-rename-${id}-${conversationId}`;
      const part: MediaPart = { type: "media", version: 1, kind: "renamed", windowId: id, previousTitle: previous.title, title };
      const state = { partsJson: JSON.stringify([part]), completedAt: now };
      const notice = await tx.conversationMessage.updateMany({ where: { id: eventId }, data: state });
      // Keep the original sequence on later renames. The snapshot includes
      // recently completed records so it can pick up an older notice's update.
      if (!notice.count) await tx.conversationMessage.create({
        data: {
          ...state, id: eventId, requestId: eventId, conversationId,
          sequence: conversation.nextSequence, role: "context", status: "complete", createdAt: now,
        },
      });
      await tx.conversation.update({
        where: { id: conversationId },
        data: {
          ...(!notice.count ? { nextSequence: { increment: 1 } } : {}),
          revision: { increment: 1 },
        },
      });
    }
    return photoDto({ ...previous, title, revision: previous.revision + 1, updatedAt: now });
  }, { isolationLevel: "ReadCommitted" });
  try {
    return await rename();
  } catch (error) {
    if (!prismaWriteConflictCode(error)) throw error;
    return rename();
  }
}
export async function deleteWindow(ownerId: string, id: string) {
  await withGalleryWrite(async (tx) => {
    await ownedPhoto(ownerId, id, tx);
    const now = new Date();
    await tx.windowPhoto.update({ where: { id }, data: {
      deletedAt: now, analysisJson: null,
      analysisStatus: "failed", analysisCompletedAt: now,
    } });
    await tx.conversation.updateMany({
      where: { galleryOwnerId: ownerId, selectedWindowPhotoId: id },
      data: { selectedWindowPhotoId: null, revision: { increment: 1 } },
    });
  });
  await cleanupDeletedMedia();
}
export async function deleteVisualization(ownerId: string, id: string) {
  await withGalleryWrite(async (tx) => {
    const job = await tx.visualizationJob.findFirst({
      where: { ownerId, id, deletedAt: null },
    });
    if (!job) throw notFound();
    const now = new Date();
    await tx.visualizationJob.update({
      where: { id },
      data: {
        deletedAt: now,
        ...(!["preparing_assets", "generating", "saving"].includes(job.status)
          ? { status: "cancelled", completedAt: now, reservedBytes: 0 }
          : {}),
      },
    });
  });
  await cleanupDeletedMedia();
}

export async function inspectGalleryMediaErasure(ownerId: string) {
  const [uploads, previews] = await Promise.all([
    prisma.windowPhoto.count({ where: { ownerId, bytes: { gt: 0 } } }),
    prisma.visualizationJob.count({
      where: {
        ownerId,
        OR: [
          { resultKey: { not: null } },
          { status: { in: ACTIVE_JOB_STATUSES } },
        ],
      },
    }),
  ]);
  return { uploads, previews };
}

export async function eraseGalleryMedia(ownerId: string) {
  await withGalleryWrite(async (tx) => {
    if (!await tx.galleryOwner.findUnique({ where: { id: ownerId }, select: { id: true } })) throw notFound();
    const now = await mediaSqlNow(tx);
    // New uploads and previews recheck this under the same Gallery lock.
    await tx.galleryOwner.updateMany({
      where: { id: ownerId, revokedAt: null },
      data: { revokedAt: now },
    });
    const uploads = await tx.windowPhoto.updateMany({
      where: { ownerId, deletedAt: null },
      data: {
        deletedAt: now,
        analysisJson: null,
        analysisStatus: "failed",
        analysisCompletedAt: now,
        analysisLeaseExpiresAt: null,
      },
    });
    // An already-deleted upload may still be retained by a comparison. Clear
    // any observations without changing the earlier deletion timestamp.
    await tx.windowPhoto.updateMany({
      where: { ownerId, deletedAt: { not: null }, analysisJson: { not: null } },
      data: { analysisJson: null },
    });
    // Work without a provider dispatch has no result writer to wait for.
    await tx.visualizationJob.updateMany({
      where: { ownerId, status: { in: PREPARATION_JOB_STATUSES } },
      data: {
        status: "cancelled", completedAt: now, reservedBytes: 0,
        claimClientId: null, claimTokenHash: null, claimExpiresAt: null,
      },
    });
    // Keep the original terminal status and usage receipts. In-flight writers
    // observe the tombstone before publishing and retain their reserved bytes
    // until they finish or expire.
    await tx.visualizationJob.updateMany({
      where: { ownerId, deletedAt: null },
      data: { deletedAt: now },
    });
    if (uploads.count) await tx.conversation.updateMany({
      where: { galleryOwnerId: ownerId, selectedWindowPhotoId: { not: null } },
      data: { selectedWindowPhotoId: null, revision: { increment: 1 } },
    });
  });
  await cleanDeletedMediaBatch(ownerId);
  return inspectGalleryMediaErasure(ownerId);
}

export async function readGalleryAsset(
  ownerId: string,
  assetType: string,
  id: string,
  signal?: AbortSignal,
) {
  if (assetType === "window") {
    const photo = await ownedPhoto(ownerId, id);
    const bytes = await readAsset(photo.assetKey, signal);
    await ownedPhoto(ownerId, id);
    return { bytes, width: photo.width, height: photo.height };
  }
  // A historical failure can show its still-saved upload in chat. After deletion,
  // only previews that own the original can serve it as a comparison.
  const where: Prisma.VisualizationJobWhereInput = assetType === "before"
    ? { id, ownerId, deletedAt: null, OR: [retainedPreviewWhere, { window: { deletedAt: null } }] }
    : { id, ownerId, deletedAt: null, status: "completed", resultKey: { not: null } };
  const eligible = (): Prisma.VisualizationJobWhereInput => {
    const createdAt = { gt: customerContentCutoff() };
    return { ...where, createdAt, window: { createdAt } };
  };
  const job = await prisma.visualizationJob.findFirst({ where: eligible() });
  if (!job) throw notFound();
  const key = assetType === "before" ? job.sourceAssetKey : assetType === "result" ? job.resultKey : null;
  if (!key) throw notFound();
  const bytes = await readAsset(key, signal);
  if (!await prisma.visualizationJob.findFirst({ where: eligible(), select: { id: true } })) throw notFound();
  return { bytes, width: job.width, height: job.height };
}
export async function readAdminAsset(
  shop: string,
  conversationId: string,
  assetType: "window" | "before" | "result",
  assetId: string,
) {
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, shop },
    select: { galleryOwnerId: true },
  });
  if (!conversation?.galleryOwnerId) throw notFound();
  const linked =
    assetType === "window"
      ? await adminWindowReference(
          conversation.galleryOwnerId,
          conversationId,
          assetId,
        )
      : await prisma.visualizationJob.findFirst({
          where: {
            id: assetId,
            ownerId: conversation.galleryOwnerId,
            conversationId,
          },
        });
  if (!linked) throw notFound();
  return readGalleryAsset(conversation.galleryOwnerId, assetType, assetId);
}
async function adminWindowReference(
  ownerId: string,
  conversationId: string,
  id: string,
) {
  if (!isMediaId(id)) return null;
  const photo = await prisma.windowPhoto.findFirst({ where: { id, ownerId } });
  if (!photo || photo.conversationId === conversationId) return photo;
  const [event, job] = await Promise.all([
    prisma.conversationMessage.findFirst({
      where: {
        conversationId,
        status: "complete",
        partsJson: { contains: JSON.stringify(id) },
        OR: [
          { partsJson: { contains: '"kind":"window"' } },
          { partsJson: { contains: '"kind":"windows"' } },
        ],
      },
      orderBy: { sequence: "desc" },
      select: { partsJson: true },
    }),
    prisma.visualizationJob.findFirst({
      where: { ownerId, conversationId, windowId: id },
      select: { id: true },
    }),
  ]);
  if (job) return photo;
  const parts: unknown = event ? JSON.parse(event.partsJson) : null;
  return Array.isArray(parts) &&
    parts.some(
      (part) =>
        isMediaPart(part) &&
        ((part.kind === "window" && part.windowId === id) ||
          (part.kind === "windows" && part.windowIds.includes(id))),
    )
    ? photo
    : null;
}
export async function ownedJob(ownerId: string, id: string) {
  const job = await prisma.visualizationJob.findFirst({
    where: { ownerId, id, deletedAt: null, ...unexpiredPreview() },
  });
  if (!job) throw notFound();
  return job;
}
export async function expirePreparations(transaction: Prisma.TransactionClient | undefined, now: Date) {
  const where = {
    status: { in: PREPARATION_JOB_STATUSES },
    deadlineAt: { lte: now },
  };
  // The background pass stays read-only when there is nothing to expire. An
  // admission already holds the Gallery lock and applies the deadline before quotas.
  if (!transaction && !await prisma.visualizationJob.findFirst({ where, select: { id: true } })) return;
  await (transaction ?? prisma).visualizationJob.updateMany({
    where,
    data: {
      status: "failed",
      error: PREPARATION_TIMEOUT_NOTICE,
      completedAt: now,
      reservedBytes: 0,
    },
  });
}
let deletedMediaCleanup: Promise<void> | undefined;
const CLEANUP_BATCH_SIZE = 20;
const CLEANUP_PARALLELISM = 4;
const CLEANUP_RETRY_MS = 2 * 60_000;

export function cleanupDeletedMedia() {
  deletedMediaCleanup ??= cleanDeletedMediaBatch().finally(() => { deletedMediaCleanup = undefined; });
  return deletedMediaCleanup;
}

async function cleanDeletedMediaBatch(ownerId?: string) {
  const now = await mediaSqlNow();
  const due = { OR: [{ mediaCleanupAfter: null }, { mediaCleanupAfter: { lte: now } }] };
  const photoWhere: Prisma.WindowPhotoWhereInput = {
    ...due,
    ownerId,
    deletedAt: { not: null },
    bytes: { gt: 0 },
    uploadStatus: { not: "saving" },
    jobs: { none: retainedPreviewWhere },
  };
  const jobWhere: Prisma.VisualizationJobWhereInput = {
    ownerId,
    resultKey: { not: null },
    status: { notIn: ACTIVE_JOB_STATUSES },
    AND: [due, { OR: [
      { deletedAt: { not: null } },
      { status: { in: ["failed", "unknown", "cancelled"] } },
    ] }],
  };
  const [photos, jobs] = await Promise.all([
    prisma.windowPhoto.findMany({
      where: photoWhere,
      select: { id: true, assetKey: true },
      orderBy: [{ mediaCleanupAfter: "asc" }, { deletedAt: "asc" }, { id: "asc" }],
      take: CLEANUP_BATCH_SIZE,
    }),
    prisma.visualizationJob.findMany({
      where: jobWhere,
      select: { id: true, resultKey: true },
      orderBy: [{ mediaCleanupAfter: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      take: CLEANUP_BATCH_SIZE,
    }),
  ]);
  // SQL records the next eligible time before I/O. A competing replica cannot
  // delete these same keys. A stopped worker's claim expires like a failed
  // deletion, and never-attempted keys come before eligible retries.
  const tasks = [...photos.map((photo) => async (retryAt: Date) => {
    const claim = await prisma.windowPhoto.updateMany({
      where: { ...photoWhere, id: photo.id },
      data: { mediaCleanupAfter: retryAt },
    });
    if (!claim.count) return;
    try {
      await removeAsset(photo.assetKey);
      await prisma.windowPhoto.updateMany({
        where: { id: photo.id, mediaCleanupAfter: retryAt },
        data: { bytes: 0, mediaCleanupAfter: null },
      });
    } catch {
      console.error("[Roman] Deleted window photo cleanup will be retried.", {
        windowId: photo.id,
      });
    }
  }), ...jobs.map((job) => async (retryAt: Date) => {
    const claim = await prisma.visualizationJob.updateMany({
      where: { ...jobWhere, id: job.id, resultKey: job.resultKey },
      data: { mediaCleanupAfter: retryAt },
    });
    if (!claim.count) return;
    try {
      await removeAsset(job.resultKey!);
      await prisma.visualizationJob.updateMany({
        where: { id: job.id, mediaCleanupAfter: retryAt, resultKey: job.resultKey },
        data: { resultKey: null, resultBytes: 0, mediaCleanupAfter: null },
      });
    } catch {
      console.error("[Roman] Deleted visualization cleanup will be retried.", {
        jobId: job.id,
      });
    }
  })];
  for (let index = 0; index < tasks.length; index += CLEANUP_PARALLELISM) {
    const retryAt = new Date((await mediaSqlNow()).getTime() + CLEANUP_RETRY_MS);
    await Promise.all(tasks.slice(index, index + CLEANUP_PARALLELISM).map((task) => task(retryAt)));
  }
}
export { ACTIVE_JOB_STATUSES };
