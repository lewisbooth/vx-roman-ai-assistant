import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ImageGenerationAttempt, Prisma } from "@prisma/client";
import { setTimeout as pause } from "node:timers/promises";
import prisma from "../db.server";
import { ConversationError, QuotaError } from "../conversations/errors.server";
import { assertTurnQuota } from "../quota/repository.server";
import { releaseUnsentProviderSpend, reserveProviderSpend, settleProviderSpend } from "../quota/reservation.server";
import { customerContentCutoff, unexpiredPreview } from "../retention/cutoff.server";
import { lockSqlResource } from "../sql-lock.server";
import { storefrontInstallationActive } from "../storefront-installation.server";
import { getCurrentContext } from "../conversations/repository.server";
import { parseProductPath } from "../../shared/product-path";
import { isKnownProductDetailUrl } from "../../shared/product-reference-rules";
import {
  isMediaId,
  type VisualizationPreparation,
  type VisualizationReference,
} from "../../shared/visualizations";
import { galleryTokenHash, type GalleryIdentity } from "./auth.server";
import { blobStorageConfigured } from "./blob-client.server.mjs";
import { ACTIVE_JOB_STATUSES, retainedPreviewWhere } from "./retained-preview.server.mjs";
import { mediaSqlNow } from "./clock.server";
import {
  MAX_ACTIVE_VISUALIZATION_JOBS,
  JOB_DEADLINE_MS,
  PRIMARY_RESPONSE_HEADERS_MS,
  FALLBACK_ATTEMPT_MS,
  MINIMUM_FALLBACK_TIME_MS,
  VISUALIZATION_CONSENT_VERSIONS,
  RESULT_RESERVATION_BYTES,
  visualizationsEnabled,
} from "./config.server";
import {
  isVisualizationProductTitle,
  VISUALIZATION_PROMPT_VERSION,
} from "./prompt.server";
import {
  activeGalleryConversation,
  cleanupDeletedMedia,
  expirePreparations,
  expireSavingUploads,
  galleryCapacity,
  hasExpiredPreparation,
  jobDto,
  mediaEvent,
  ownedJob,
  ownedPhoto,
  requestHash,
  withGalleryWrite,
} from "./repository.server";
import { readAsset, removeAsset, writeAsset } from "./storage.server";
import { fetchProductReferences, ProductImageError } from "./product-images.server";
import { verifyVisualizationProduct } from "./product-provenance.server";
import { mediaRequestDiagnostics, mediaStageProgress, safeMediaFailure } from "./diagnostics.server";
import {
  FALLBACK_IMAGE_MODEL,
  generateVisualizationAttempt,
  PRIMARY_IMAGE_MODEL,
} from "./provider.server";
import {
  estimateImageUsage,
  imageRateFor,
  parseImageRateSnapshot,
} from "../pricing/image-estimate.server";

// The one-use preparation claim starts exactly one worker. Its immutable job
// deadline bounds that worker's ownership, including on another replica.
const tasks = new Map<string, Promise<void>>();
const GALLERY_MAINTENANCE_INTERVAL_MS = 30_000;
// Allow a provider response or a bounded Blob write to settle at its deadline.
const JOB_SETTLEMENT_GRACE_MS = 30_000;
// Budget headroom for one medium result and at most five optimized 1K inputs.
// The Images API publishes estimates and does not guarantee a billing ceiling.
const PREVIEW_RESERVATION_TOKENS = { textInput: 5_000, imageInput: 100_000, imageOutput: 20_000 };
let maintenanceTimer: ReturnType<typeof setTimeout> | undefined;

export async function recoverImageJobs() {
  const now = await mediaSqlNow();
  await expirePreparations(undefined, now);
  const overdue = {
    status: { in: ["generating", "saving"] },
    deadlineAt: { lte: new Date(now.getTime() - JOB_SETTLEMENT_GRACE_MS) },
  };
  const candidates = await prisma.visualizationJob.findMany({
    where: overdue, select: { id: true }, orderBy: { deadlineAt: "asc" }, take: MAX_ACTIVE_VISUALIZATION_JOBS,
  });
  if (candidates.length) await withGalleryWrite(async (tx) => {
    const ids = candidates.map(({ id }) => id);
    await tx.imageGenerationAttempt.updateMany({
      where: { jobId: { in: ids }, job: overdue, status: "dispatched", completedAt: null },
      data: { status: "unknown", errorCode: "process_interrupted", completedAt: now },
    });
    await tx.visualizationJob.updateMany({
      where: { id: { in: ids }, ...overdue },
      data: {
        status: "unknown",
        error:
          "Generation was interrupted. Check its status before creating another preview.",
        reservedBytes: 0,
        completedAt: now,
      },
    });
  });
  await expireSavingUploads();
  await cleanupDeletedMedia();
}

export function startGalleryMaintenance() {
  if (maintenanceTimer || !blobStorageConfigured()) return;
  const schedule = () => {
    maintenanceTimer = setTimeout(() => {
      void recoverImageJobs().catch(() => console.warn("[Roman] Gallery maintenance will be retried.")).finally(schedule);
    }, GALLERY_MAINTENANCE_INTERVAL_MS).unref();
  };
  schedule();
}
export async function startVisualization(
  owner: GalleryIdentity,
  conversationId: string,
  input: { requestId: string; retryJobId: string } | {
    requestId: string;
    windowId: string;
    productPath: string;
    targetDescription?: string;
  },
  assertOwner?: (tx: Prisma.TransactionClient) => Promise<void>,
) {
  if (!visualizationsEnabled(owner.shop))
    throw new ConversationError(
      503,
      "Visualizations are currently unavailable.",
    );
  const retry = "retryJobId" in input;
  if (
    !isMediaId(input.requestId) ||
    (retry ? !isMediaId(input.retryJobId) : (
      !isMediaId(input.windowId) ||
      (input.targetDescription !== undefined &&
        (typeof input.targetDescription !== "string" ||
          input.targetDescription.length > 300 ||
          /\p{Cc}/u.test(input.targetDescription)))
    ))
  )
    throw new ConversationError(
      400,
      "Send a valid window and visualization request.",
    );
  const productPath = retry ? null : parseProductPath(input.productPath);
  const hash = requestHash(retry ? { retryJobId: input.retryJobId } : {
    windowId: input.windowId,
    productPath,
    targetDescription: input.targetDescription ?? null,
  });
  // Already accepted request IDs retain their original fingerprint.
  const previousHash = (cleanup: boolean) => retry ? hash : requestHash({
    windowId: input.windowId,
    productPath,
    cleanup,
    targetDescription: input.targetDescription ?? null,
  });
  const matchesRequest = (stored: string) =>
    stored === hash || stored === previousHash(true) || stored === previousHash(false);
  const diagnostics = mediaRequestDiagnostics("preview_admission", input.requestId);
  const existing = await prisma.visualizationJob.findUnique({
    where: {
      ownerId_requestId: { ownerId: owner.id, requestId: input.requestId },
    },
    include: { window: { select: { createdAt: true } } },
  }).catch(diagnostics.rethrow);
  const cutoff = customerContentCutoff();
  if (existing) {
    if (existing.createdAt <= cutoff || existing.window.createdAt <= cutoff || !matchesRequest(existing.requestHash) || existing.deletedAt || (retry && existing.conversationId !== conversationId))
      throw new ConversationError(
        409,
        "This request was already used for a different visualization.",
      );
    return jobDto(existing);
  }
  return withGalleryWrite(async (tx) => {
    diagnostics.enter("conversation_ownership");
    await assertOwner?.(tx);
    const conversation = await activeGalleryConversation(tx, conversationId, owner.id, owner.shop);
    if (!conversation)
      throw new ConversationError(
        409,
        "Start a chat before visualizing a blind.",
      );
    diagnostics.enter("request_duplicate");
    const duplicate = await tx.visualizationJob.findUnique({
      where: {
        ownerId_requestId: { ownerId: owner.id, requestId: input.requestId },
      },
      include: { window: { select: { createdAt: true } } },
    });
    if (duplicate) {
      if (duplicate.createdAt <= cutoff || duplicate.window.createdAt <= cutoff || !matchesRequest(duplicate.requestHash) || duplicate.deletedAt || (retry && duplicate.conversationId !== conversationId))
        throw new ConversationError(
          409,
          "This request was already used for a different visualization.",
        );
      return jobDto(duplicate);
    }
    diagnostics.enter("turn_quota");
    const admittedAt = await assertTurnQuota(tx, conversationId);
    // Release expired reservations before applying the exact admission quota.
    diagnostics.enter("release_expired_preparations");
    const now = await mediaSqlNow(tx);
    await expirePreparations(tx, now);
    diagnostics.enter("verify_product_and_photo");
    const previous = retry ? await tx.visualizationJob.findFirst({
      where: { id: input.retryJobId, ownerId: owner.id, conversationId, status: "failed", deletedAt: null, ...unexpiredPreview(customerContentCutoff(now)) },
    }) : null;
    if (retry && !previous)
      throw new ConversationError(409, "This preview can only be retried in its original chat after it has failed.");
    const product = previous
      ? { path: previous.productPath, title: previous.productTitle }
      : (await getCurrentContext(conversationId, tx)).current.activeProduct;
    if (!product || (!retry && product.path !== productPath))
      throw new ConversationError(
        409,
        "Choose this blind before visualizing it.",
      );
    const photo = await ownedPhoto(owner.id, retry ? previous!.windowId : input.windowId, tx);
    if (!VISUALIZATION_CONSENT_VERSIONS.includes(photo.consentVersion))
      throw new ConversationError(
        409,
        "This photo needs updated image consent. Upload it again.",
      );
    diagnostics.enter("preview_capacity");
    const [activeOwner, activeGlobal, hourly, total] = await Promise.all([
      tx.visualizationJob.count({
        where: { ownerId: owner.id, status: { in: ACTIVE_JOB_STATUSES } },
      }),
      tx.visualizationJob.count({
        where: { status: { in: ACTIVE_JOB_STATUSES } },
      }),
      tx.visualizationJob.count({
        where: {
          ownerId: owner.id,
          createdAt: { gte: new Date(Date.now() - 3_600_000) },
        },
      }),
      tx.visualizationJob.count({
        where: { ownerId: owner.id, ...retainedPreviewWhere },
      }),
    ]);
    if (activeOwner || activeGlobal >= MAX_ACTIVE_VISUALIZATION_JOBS)
      throw new ConversationError(
        429,
        "A preview is already being prepared. Please try again when it finishes.",
      );
    if (hourly >= 10 || total >= 500)
      throw new ConversationError(
        429,
        "Your visualization limit has been reached. Try later or delete an old preview.",
      );
    diagnostics.enter("gallery_storage_capacity");
    await galleryCapacity(tx, owner, RESULT_RESERVATION_BYTES);
    diagnostics.enter("record_preview");
    const job = await tx.visualizationJob.create({
      data: {
        id: randomUUID(),
        ownerId: owner.id,
        conversationId,
        windowId: photo.id,
        createdAt: admittedAt,
        requestId: input.requestId,
        requestHash: hash,
        windowRevision: photo.revision,
        windowTitle: photo.title,
        sourceAssetKey: photo.assetKey,
        productPath: product.path,
        productTitle: product.title,
        productJson: previous?.productJson ?? JSON.stringify(product),
        targetDescription: retry ? previous!.targetDescription : input.targetDescription?.trim() || null,
        promptVersion: VISUALIZATION_PROMPT_VERSION,
        width: photo.width,
        height: photo.height,
        deadlineAt: new Date(now.getTime() + JOB_DEADLINE_MS),
      },
    });
    if (!retry) await tx.conversation.update({
      where: { id: conversationId },
      data: { selectedWindowPhotoId: photo.id },
    });
    await mediaEvent(
      tx,
      conversationId,
      {
        type: "media",
        version: 1,
        kind: "visualization",
        jobId: job.id,
        customerIntent: true,
        continuationRequestId: input.requestId,
      },
      job.id,
    );
    return jobDto(job);
  }, diagnostics.enter).catch(diagnostics.rethrow);
}
export async function claimPreparation(
  ownerId: string,
  jobId: string,
  clientId: string,
) {
  const owner = await prisma.galleryOwner.findUniqueOrThrow({
    where: { id: ownerId },
    select: { shop: true },
  });
  if (!visualizationsEnabled(owner.shop))
    throw new ConversationError(
      503,
      "Visualizations are currently unavailable.",
    );
  if (!isMediaId(clientId))
    throw new ConversationError(
      400,
      "A valid image preparation client is required.",
    );
  const token = randomBytes(32).toString("base64url");
  const now = await mediaSqlNow();
  const claimed = await prisma.visualizationJob.updateMany({
    where: {
      id: jobId,
      ownerId,
      deletedAt: null,
      status: "awaiting_product",
      ...unexpiredPreview(customerContentCutoff(now)),
      deadlineAt: { gt: now },
      OR: [
        { claimExpiresAt: null },
        { claimExpiresAt: { lte: now } },
        { claimClientId: clientId },
      ],
    },
    data: {
      claimClientId: clientId,
      claimTokenHash: galleryTokenHash(token),
      claimExpiresAt: new Date(
        Math.min(
          now.getTime() + 45_000,
          (await ownedJob(ownerId, jobId)).deadlineAt.getTime(),
        ),
      ),
    },
  });
  if (!claimed.count) return { claim: null };
  return {
    claim: { token, productPath: (await ownedJob(ownerId, jobId)).productPath },
  };
}
export async function completePreparation(
  owner: GalleryIdentity,
  jobId: string,
  token: string,
  preparation?: VisualizationPreparation,
  error?: string,
) {
  const job = await ownedJob(owner.id, jobId);
  if (job.status !== "awaiting_product" || hasExpiredPreparation(job)) return jobDto(job);
  const now = await mediaSqlNow();
  if (!visualizationsEnabled(owner.shop))
    throw new ConversationError(
      503,
      "Visualizations are currently unavailable.",
    );
  if (
    typeof token !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(token) ||
    job.claimTokenHash !== galleryTokenHash(token) ||
    !job.claimExpiresAt ||
    job.claimExpiresAt.getTime() <= now.getTime()
  )
    throw new ConversationError(
      409,
      "This product preparation claim has expired.",
    );
  if (error) {
    if (typeof error !== "string" || error.length > 300)
      throw new ConversationError(
        400,
        "Send a valid product preparation result.",
      );
    await prisma.visualizationJob.updateMany({
      where: {
        id: jobId,
        ownerId: owner.id,
        deletedAt: null,
        status: "awaiting_product",
        ...unexpiredPreview(customerContentCutoff(now)),
        claimTokenHash: job.claimTokenHash,
        claimExpiresAt: { gt: now },
        deadlineAt: { gt: now },
      },
      data: {
        status: "failed",
        error: "The product images could not be prepared. Please try again.",
        reservedBytes: 0,
        completedAt: now,
      },
    });
    return jobDto(await ownedJob(owner.id, jobId));
  }
  if (
    !preparation ||
    preparation.productPath !== job.productPath ||
    (preparation.productTitle !== undefined &&
      !isVisualizationProductTitle(preparation.productTitle)) ||
    (preparation.variantId !== undefined &&
      (typeof preparation.variantId !== "string" || !/^[1-9]\d{0,19}$/.test(preparation.variantId))) ||
    !Array.isArray(preparation.references) ||
    preparation.references.length < 1 ||
    preparation.references.length > 4 ||
    preparation.references.some(
      (ref) =>
        !ref ||
        typeof ref.url !== "string" ||
        ref.url.length > 2048 ||
        !["installation", "detail", "unknown"].includes(ref.role) ||
        typeof ref.alt !== "string" ||
        ref.alt.length > 200,
    )
  )
    throw new ConversationError(
      400,
      "Product references do not match the accepted visualization.",
    );
  const references = preparation.references.filter((reference) => {
    const url = URL.parse(reference.url);
    return (
      reference.role !== "detail" && (!url || !isKnownProductDetailUrl(url))
    );
  });
  const accepted = await prisma.visualizationJob.updateMany({
    where: {
      id: jobId,
      ownerId: owner.id,
      deletedAt: null,
      status: "awaiting_product",
      ...unexpiredPreview(customerContentCutoff(now)),
      claimTokenHash: job.claimTokenHash,
      claimExpiresAt: { gt: now },
      deadlineAt: { gt: now },
    },
    data: {
      status: "preparing_assets",
      referencesJson: JSON.stringify(references),
      productJson: JSON.stringify({
        ...JSON.parse(job.productJson),
        generationTitle: preparation.productTitle,
        variantId: preparation.variantId,
      }),
      claimTokenHash: null,
      claimExpiresAt: null,
      // Awaiting-product jobs can survive a restart without a paid dispatch.
      promptVersion: VISUALIZATION_PROMPT_VERSION,
    },
  });
  if (accepted.count) launchJob(jobId, owner.origin);
  return jobDto(await ownedJob(owner.id, jobId));
}
function previewJobProgress() {
  const progress = mediaStageProgress("load_job");
  return {
    committedAttempts: 0,
    providerCalls: 0,
    mark: progress.enter,
    snapshot() {
      return {
        ...progress.snapshot(),
        committedAttempts: this.committedAttempts,
        providerAttempted: this.providerCalls > 0,
      };
    },
  };
}

function launchJob(id: string, origin: string) {
  if (tasks.has(id)) return;
  const progress = previewJobProgress();
  const task = executeJob(id, origin, progress)
    .catch(async (error: unknown) => {
      const productImageError = error instanceof ProductImageError;
      if (!(error instanceof QuotaError)) {
        // Keep the failure evidence even if the follow-up SQL read also fails.
        console.warn("[Roman] Visualization job failed.", {
          jobId: id,
          ...progress.snapshot(),
          ...(productImageError ? { code: error.code } : safeMediaFailure(error)),
        });
      }
      progress.mark("recover_outcome");
      const latest = await prisma.imageGenerationAttempt.findFirst({
        where: { jobId: id },
        orderBy: { ordinal: "desc" },
      });
      const status = latest && ["dispatched", "unknown"].includes(latest.status) ? "unknown" : "failed";
      if (error instanceof QuotaError) {
        await finishJob(id, status, error.message);
        return;
      }
      await finishJob(
        id,
        status,
        productImageError
          ? "The product images could not be prepared. Please try again."
          : "The visualization could not finish. Please check its status.",
      );
    })
    .finally(async () => {
      try {
        await cleanupDeletedMedia();
      } finally {
        tasks.delete(id);
      }
    });
  tasks.set(id, task);
  // Task lifetime belongs to this process, never a storefront request signal.
  void task.catch((error: unknown) =>
    console.error("[Roman] Visualization recovery could not be persisted.", {
      jobId: id,
      ...progress.snapshot(),
      ...safeMediaFailure(error),
    }),
  );
}
async function finishJob(
  id: string,
  status: "failed" | "unknown" | "completed",
  error: string | null,
  resultKey?: string,
  resultBytes?: number,
) {
  const published = await withGalleryWrite(async (tx) => {
    const job = await tx.visualizationJob.findUnique({ where: { id } });
    if (!job) return false;
    if (!ACTIVE_JOB_STATUSES.includes(job.status))
      return job.status === "completed" && job.resultKey === resultKey;
    if (status === "unknown") await tx.imageGenerationAttempt.updateMany({
      where: { jobId: id, status: "dispatched", completedAt: null },
      data: { status: "unknown", errorCode: "process_interrupted", completedAt: new Date() },
    });
    if (job.deletedAt) {
      await tx.visualizationJob.update({
        where: { id },
        data: {
          status: "cancelled",
          reservedBytes: 0,
          completedAt: new Date(),
        },
      });
      return false;
    }
    await tx.visualizationJob.update({
      where: { id },
      data: {
        status,
        error,
        resultKey,
        resultBytes,
        reservedBytes: 0,
        completedAt: new Date(),
      },
    });
    await mediaEvent(
      tx,
      job.conversationId,
      { type: "media", version: 1, kind: "outcome", jobId: id, status },
      `visualization-outcome-${id}`,
    );
    return true;
  });
  if (!published && resultKey) await removeAsset(resultKey);
}
async function executeJob(id: string, origin: string, progress: ReturnType<typeof previewJobProgress>) {
  const job = await prisma.visualizationJob.findUniqueOrThrow({
    where: { id },
    include: {
      owner: { select: { shop: true, revokedAt: true } },
      window: {
        select: {
          ownerId: true, uploadStatus: true, assetKey: true, width: true, height: true, sha256: true, createdAt: true,
        },
      },
    },
  });
  if (job.deletedAt || job.owner.revokedAt) {
    await finishJob(id, "failed", "This visualization was cancelled.");
    return;
  }
  if (job.status !== "preparing_assets") return;
  const shop = job.owner.shop;
  const queuedAt = job.createdAt;
  function photosHaveExpired() {
    const cutoff = customerContentCutoff();
    return queuedAt <= cutoff || job.window.createdAt <= cutoff;
  }
  progress.mark("check_installation");
  if (!visualizationsEnabled(shop) || photosHaveExpired() || !await storefrontInstallationActive(shop, undefined, queuedAt)) {
    await finishJob(
      id,
      "failed",
      "Visualizations are currently unavailable.",
    );
    return;
  }
  const selected = JSON.parse(job.referencesJson) as VisualizationReference[];
  if (!selected.length) {
    await finishJob(
      id,
      "failed",
      "This blind has no usable product image. Please choose another blind.",
    );
    return;
  }
  // The accepted job owns a frozen reference even if the upload was removed.
  progress.mark("validate_room_photo");
  const photo = job.window;
  if (
    photo.ownerId !== job.ownerId ||
    photo.uploadStatus !== "ready" ||
    photo.assetKey !== job.sourceAssetKey ||
    photo.width !== job.width ||
    photo.height !== job.height
  )
    throw new Error("The saved window photo changed.");
  const signal = AbortSignal.timeout(
    Math.max(1, job.deadlineAt.getTime() - Date.now()),
  );
  const preparation = JSON.parse(job.productJson);
  progress.mark("verify_product");
  const product = await verifyVisualizationProduct({
    origin,
    path: job.productPath,
    requestedTitle: preparation.generationTitle,
    requestedVariant: preparation.variantId,
    selected,
    signal,
  });
  progress.mark("read_room_photo");
  const bytes = await readAsset(job.sourceAssetKey);
  if (createHash("sha256").update(bytes).digest("hex") !== photo.sha256)
    throw new Error("The saved window photo changed.");
  const room = {
    bytes,
    width: job.width,
    height: job.height,
    sha256: photo.sha256,
  };
  progress.mark("prepare_references");
  const references = await fetchProductReferences(product.references, {
    allowedOrigins: [origin, "https://cdn.shopify.com"],
    signal,
  });
  progress.mark("persist_references");
  const prepared = await prisma.visualizationJob.updateMany({
    where: { id, status: "preparing_assets", deletedAt: null },
    data: {
      productJson: JSON.stringify({
        ...preparation,
        generationTitle: product.productTitle,
      }),
      referencesJson: JSON.stringify(
        references.map((ref) => ({
          url: ref.url,
          role: ref.role,
          sha256: ref.image.sha256,
          width: ref.image.width,
          height: ref.image.height,
        })),
      ),
    },
  });
  if (!prepared.count) {
    await finishJob(id, "failed", "This visualization was cancelled.");
    return;
  }
  const productTitle = product.productTitle;
  for (const [index, model] of ([
    PRIMARY_IMAGE_MODEL,
    FALLBACK_IMAGE_MODEL,
  ] as const).entries()) {
    progress.mark("check_dispatch");
    signal.throwIfAborted();
    if (!visualizationsEnabled(shop) || photosHaveExpired()) {
      await finishJob(
        id,
        "failed",
        "Visualizations are currently unavailable.",
      );
      return;
    }
    const active = await prisma.visualizationJob.findFirst({
      where: { id, deletedAt: null },
    });
    if (!active) {
      await finishJob(id, "failed", "This visualization was cancelled.");
      return;
    }
    const now = new Date();
    const rate = imageRateFor(model, now);
    if (!rate) {
      await finishJob(
        id,
        "failed",
        "Visualizations are temporarily unavailable.",
      );
      return;
    }
    // Reserve each separately billed attempt, including provider failover.
    // The budget transaction must finish before taking either media lock.
    const attemptId = randomUUID();
    const { prices } = rate;
    let attempt: ImageGenerationAttempt | null = null;
    let authorization: "reserving" | "fencing" | "ready" | "denied" = "reserving";
    try {
      progress.mark("dispatch_reserve_spend");
      await reserveProviderSpend({
        id: attemptId,
        kind: "image",
        conversationId: job.conversationId,
        initiatedAt: job.createdAt,
        usd: (
          PREVIEW_RESERVATION_TOKENS.textInput * Math.max(prices.textInputPerMillion, prices.cachedTextInputPerMillion) +
          PREVIEW_RESERVATION_TOKENS.imageInput * Math.max(prices.imageInputPerMillion, prices.cachedImageInputPerMillion) +
          PREVIEW_RESERVATION_TOKENS.imageOutput * prices.imageOutputPerMillion
        ) / 1_000_000,
        maxDurationMs: index === 0 ? JOB_DEADLINE_MS : FALLBACK_ATTEMPT_MS,
      });
      authorization = "fencing";
      attempt = await withGalleryWrite(async (tx) => {
        progress.mark("dispatch_installation_lock");
        await lockSqlResource(tx, `RomanShopInstallation:${shop}`);
        progress.mark("dispatch_check_installation");
        const dispatchTime = await mediaSqlNow(tx);
        if (!visualizationsEnabled(shop) || !await storefrontInstallationActive(shop, tx, queuedAt))
          return null;
        const cutoff = customerContentCutoff(dispatchTime);
        progress.mark("dispatch_claim_job");
        const allowed = await tx.visualizationJob.updateMany({
          where: {
            id,
            deletedAt: null,
            createdAt: { gt: cutoff },
            window: { createdAt: { gt: cutoff } },
            owner: { revokedAt: null },
            status: index === 0 ? "preparing_assets" : "generating",
            deadlineAt: {
              gt: new Date(dispatchTime.getTime() + (index === 0 ? 0 : MINIMUM_FALLBACK_TIME_MS)),
            },
          },
          data: {
            status: "generating",
            ...(index === 0 ? { startedAt: dispatchTime } : {}),
          },
        });
        if (!allowed.count) return null;
        progress.mark("dispatch_insert_attempt");
        return tx.imageGenerationAttempt.create({
          data: {
            id: attemptId,
            jobId: id,
            conversationId: job.conversationId,
            ordinal: index + 1,
            model,
            status: "dispatched",
            rateSnapshotJson: JSON.stringify(rate),
          },
        });
      }, (stage) => progress.mark(`dispatch_${stage}`));
      if (attempt) {
        progress.committedAttempts++;
        progress.mark("dispatch_recheck");
        const currentJob = await prisma.visualizationJob.findFirst({
          where: { id, deletedAt: null, owner: { revokedAt: null } },
          select: { id: true },
        });
        if (currentJob && await storefrontInstallationActive(shop, undefined, queuedAt) &&
          visualizationsEnabled(shop) && !photosHaveExpired() && !signal.aborted)
          authorization = "ready";
      }
    } catch (error) {
      if (authorization === "reserving" && error instanceof QuotaError) authorization = "denied";
      throw error;
    } finally {
      if (authorization === "reserving" || authorization === "fencing") {
        // Neither a failed fence nor a lost commit acknowledgement can start
        // the provider. Close any committed receipt and release this hold.
        try {
          if (authorization === "fencing") {
            await prisma.$transaction(async (tx) => {
              await tx.imageGenerationAttempt.updateMany({
                where: { id: attemptId, status: "dispatched" },
                data: {
                  status: "failed",
                  errorCode: signal.aborted ? "provider_cancelled" : "dispatch_not_started",
                  completedAt: new Date(),
                },
              });
              await releaseUnsentProviderSpend(attemptId, tx);
            });
          } else {
            await releaseUnsentProviderSpend(attemptId);
          }
        } catch (error) {
          console.error("[Roman] Unsent preview reservation could not be released.", {
            jobId: id,
            ...safeMediaFailure(error),
          });
        }
      }
    }
    if (!attempt || authorization !== "ready") {
      await finishJob(
        id,
        "failed",
        attempt ? "Visualizations are currently unavailable." : "Your preview could not finish.",
      );
      return;
    }
    const attemptSignal = index === 0
      ? signal
      : AbortSignal.any([signal, AbortSignal.timeout(FALLBACK_ATTEMPT_MS)]);
    progress.mark("provider_call");
    progress.providerCalls++;
    const result = await generateVisualizationAttempt(
      {
        model,
        requestId: attempt.id,
        ownerId: job.ownerId,
        room,
        references,
        productTitle,
        signal: attemptSignal,
        primaryResponseHeadersMs: index === 0 ? PRIMARY_RESPONSE_HEADERS_MS : undefined,
        onReceipt: async (receipt) => {
          progress.mark("persist_provider_receipt");
          const cost = estimateImageUsage(
            {
              ...receipt.usage,
              usageValid: receipt.usageValid,
              model,
              createdAt: attempt.createdAt,
            },
            parseImageRateSnapshot(attempt.rateSnapshotJson),
          );
          await prisma.$transaction(async (tx) => {
            await tx.imageGenerationAttempt.update({
              where: { id: attempt.id },
              data: {
                status: receipt.outcome,
                providerRequestId: receipt.providerRequestId,
                errorCode: receipt.errorCode,
                ...receipt.usage,
                usageValid: receipt.usageValid,
                usageJson: receipt.usageEvidenceJson,
                costUsd: cost.usd,
                costEvidence: cost.evidence,
                costReason: cost.reason,
                completedAt: new Date(),
              },
            });
            // The provider classifies an explicit model-missing or overloaded
            // response as unavailable only when generation and usage are absent.
            if (receipt.outcome === "failed" && receipt.errorCode === "provider_model_unavailable") {
              await releaseUnsentProviderSpend(attempt.id, tx);
            } else {
              await settleProviderSpend(attempt.id, tx);
            }
          });
          progress.mark("provider_result");
        },
      },
      { apiKey: process.env.OPENAI_API_KEY! },
    );
    if (result.image) {
      progress.mark("reserve_result_asset");
      const key = `${id}.jpg`;
      const saving = await prisma.visualizationJob.updateMany({
        where: {
          id,
          deletedAt: null,
          status: "generating",
          deadlineAt: { gt: await mediaSqlNow() },
        },
        data: {
          status: "saving",
          resultKey: key,
          resultBytes: result.image.bytes.length,
          // Exchange the maximum reservation for the known image size in one
          // write. A concurrent quota check must never count both or neither.
          reservedBytes: 0,
        },
      });
      if (!saving.count) {
        await finishJob(id, "failed", "This visualization was cancelled.");
        return;
      }
      progress.mark("write_result");
      await writeAsset(result.image.bytes, key, job.deadlineAt);
      progress.mark("publish_result");
      await finishJob(id, "completed", null, key, result.image.bytes.length);
      return;
    }
    if (index === 0 && result.receipt.temporaryFailure) {
      progress.mark("wait_for_fallback");
      const delay = (result.receipt.retryAfterSeconds ?? 0) * 1000;
      if (delay < job.deadlineAt.getTime() - Date.now() - MINIMUM_FALLBACK_TIME_MS) {
        if (delay) await pause(delay, undefined, { signal });
        continue;
      }
    }
    const fallbackTimedOut =
      index === 1 && attemptSignal.aborted && result.receipt.errorCode === "provider_cancelled";
    const ambiguous =
      result.receipt.outcome === "unknown" && !result.receipt.temporaryFailure && !fallbackTimedOut;
    progress.mark("publish_failure");
    await finishJob(
      id,
      ambiguous ? "unknown" : "failed",
      result.imageErrorCode
        ? "The returned image could not be saved. Please try a new preview."
        : "Your preview could not finish.",
    );
    return;
  }
}
