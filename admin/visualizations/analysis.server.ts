import { createHash, randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { Prisma, WindowPhoto } from "@prisma/client";
import prisma from "../db.server";
import { ConversationError } from "../conversations/errors.server";
import { ROOM_ANALYSIS_VERSION } from "../prompts/room-analysis.server";
import { ROOM_ANALYSIS_WAIT_MS } from "../../shared/room-analysis";
import { isMediaId } from "../../shared/visualizations";
import { recordModelUsage } from "../usage/repository.server";
import { estimateTokenReservationUsd } from "../quota/reservation-prices.server";
import { recordProviderAttempt, releaseUnsentProviderSpend, settleProviderSpend, settleUnconfirmedProviderSpend } from "../quota/reservation.server";
import { lockSqlResource } from "../sql-lock.server";
import { customerContentCutoff, unexpiredMedia } from "../retention/cutoff.server";
import { storefrontInstallationActive } from "../storefront-installation.server";
import { mediaSqlNow } from "./clock.server";
import { MEDIA_CONSENT_VERSION, visualizationsEnabled } from "./config.server";
import { readAsset } from "./storage.server";
import { analyzeRoomPhoto, analysisUsage, ROOM_ANALYSIS_MAX_OUTPUT_TOKENS, ROOM_ANALYSIS_MODEL, ROOM_ANALYSIS_TIMEOUT_MS } from "./analysis-provider.server";
import { photoAnalysisFacts, type WindowAnalysisRead } from "./photo-metadata.server";

const MAX_CONCURRENT = 2;
const MAX_ATTEMPTS = 2;
// Use the model's published context window to cover the image and prompt,
// including provider charges for the most expensive supported input tier.
const ROOM_ANALYSIS_CONTEXT_TOKENS = 1_050_000;
// Covers the entire 30-second provider request plus SQL/Blob bookkeeping.
const LEASE_MS = 120_000;
const tasks = new Set<string>();
let pumping: Promise<void> | undefined;
let pumpAgain = false;
let timer: ReturnType<typeof setInterval> | undefined;

async function availablePhoto(ownerId: string, windowId: string) {
  const photo = isMediaId(windowId) ? await prisma.windowPhoto.findFirst({ where: {
    id: windowId, ownerId, uploadStatus: "ready", deletedAt: null, owner: { revokedAt: null },
    ...unexpiredMedia(),
  } }) : null;
  if (!photo) throw new ConversationError(404, "This image is no longer available.");
  return photo;
}
export async function readWindowAnalysis(ownerId: string, windowId: string): Promise<WindowAnalysisRead | null> {
  return photoAnalysisFacts(await availablePhoto(ownerId, windowId));
}
/** Cancelling the waiter or ending chat never cancels background analysis. */
export async function waitForWindowAnalysis(ownerId: string, windowId: string, timeoutMs = ROOM_ANALYSIS_WAIT_MS, signal?: AbortSignal) {
  const deadline = Date.now() + Math.max(0, Math.min(ROOM_ANALYSIS_WAIT_MS, timeoutMs));
  kickRoomAnalysis();
  for (;;) {
    signal?.throwIfAborted();
    const result = await readWindowAnalysis(ownerId, windowId);
    if (!result || !["queued", "analyzing"].includes(result.status) || Date.now() >= deadline) return result;
    await pause(Math.min(100, deadline - Date.now()), undefined, { signal });
  }
}

async function recoverExpiredAnalyses(tx: Prisma.TransactionClient, now: Date) {
  const expired = await tx.windowPhoto.findMany({
    where: { analysisLeaseExpiresAt: { lte: now } },
    select: { id: true, analysisUsageId: true, analysisAttempts: true, analysisStatus: true, deletedAt: true },
    take: 16, orderBy: { analysisLeaseExpiresAt: "asc" },
  });
  for (const photo of expired) {
    const receipt = photo.analysisUsageId ? await tx.modelUsage.findUnique({
      where: { id: photo.analysisUsageId }, select: { status: true },
    }) : null;
    // Dispatch requires a committed receipt. Only an unsubmitted claim is replayable.
    const requeue = !receipt && !photo.deletedAt && photo.analysisAttempts < MAX_ATTEMPTS;
    const released = await tx.windowPhoto.updateMany({
      where: { id: photo.id, analysisUsageId: photo.analysisUsageId, analysisStatus: photo.analysisStatus, analysisLeaseExpiresAt: { lte: now } },
      data: {
        analysisLeaseExpiresAt: null,
        ...(photo.analysisStatus === "analyzing" ? {
          analysisStatus: requeue ? "queued" : "failed", analysisJson: null, analysisCompletedAt: requeue ? null : now,
        } : {}),
      },
    });
    if (released.count && photo.analysisUsageId && receipt?.status === "pending") {
      const interrupted = await tx.modelUsage.updateMany({
        where: { id: photo.analysisUsageId, assistantId: photo.id, status: "pending" },
        data: { status: "unavailable", completedAt: now },
      });
      if (interrupted.count) await settleUnconfirmedProviderSpend(photo.analysisUsageId, tx);
    } else if (released.count && photo.analysisUsageId && !receipt) {
      // A claim may have recorded accounting before its dispatch fence.
      await releaseUnsentProviderSpend(photo.analysisUsageId, tx);
    }
  }
}

async function claimAnalysis() {
  return prisma.$transaction(async (tx) => {
    await lockSqlResource(tx, "RomanRoomAnalysis");
    const now = await mediaSqlNow(tx);
    await recoverExpiredAnalyses(tx, now);
    // A deleted photo can still have an in-flight paid call until its lease ends.
    const active = await tx.windowPhoto.count({ where: { analysisLeaseExpiresAt: { gt: now } } });
    if (active >= MAX_CONCURRENT) return null;
    const photo = await tx.windowPhoto.findFirst({ where: {
      analysisStatus: "queued", analysisVersion: ROOM_ANALYSIS_VERSION, consentVersion: MEDIA_CONSENT_VERSION,
      analysisAttempts: { lt: MAX_ATTEMPTS }, uploadStatus: "ready", deletedAt: null,
      ...unexpiredMedia(customerContentCutoff(now)),
      owner: { revokedAt: null },
    }, include: { owner: { select: { shop: true } } }, orderBy: [{ analysisQueuedAt: "asc" }, { id: "asc" }] });
    if (!photo) return null;
    const usageId = randomUUID();
    const claimed = await tx.windowPhoto.updateMany({ where: {
      id: photo.id, analysisStatus: "queued", deletedAt: null, owner: { revokedAt: null },
    }, data: {
      analysisStatus: "analyzing", analysisAttempts: { increment: 1 }, analysisStartedAt: now,
      analysisUsageId: usageId, analysisLeaseExpiresAt: new Date(now.getTime() + LEASE_MS),
    } });
    return claimed.count ? { photo, usageId } : null;
  });
}
async function runAnalysis(photo: WindowPhoto, shop: string, usageId: string) {
  const signal = AbortSignal.timeout(ROOM_ANALYSIS_TIMEOUT_MS);
  let attemptMayExist = false;
  let dispatched = false;
  try {
    if (!visualizationsEnabled(shop) || !await storefrontInstallationActive(shop, undefined, photo.createdAt))
      throw new Error("Room analysis is unavailable.");
    const live = await availablePhoto(photo.ownerId, photo.id);
    if (live.consentVersion !== MEDIA_CONSENT_VERSION || live.analysisVersion !== ROOM_ANALYSIS_VERSION)
      throw new Error("Room analysis is unavailable.");
    const bytes = await readAsset(photo.assetKey);
    if (createHash("sha256").update(bytes).digest("hex") !== photo.sha256) throw new Error("The saved image changed.");
    signal.throwIfAborted();
    // Upload admission already checked spend. Preserve uncertain-charge
    // evidence before entering the installation and photo fences.
    const usd = estimateTokenReservationUsd(ROOM_ANALYSIS_MODEL, ROOM_ANALYSIS_CONTEXT_TOKENS, ROOM_ANALYSIS_MAX_OUTPUT_TOKENS);
    attemptMayExist = true;
    await recordProviderAttempt({
      id: usageId,
      kind: "model",
      conversationId: photo.conversationId,
      initiatedAt: photo.createdAt,
      usd,
      maxDurationMs: ROOM_ANALYSIS_TIMEOUT_MS,
    });
    await prisma.$transaction(async (tx) => {
      await lockSqlResource(tx, `RomanShopInstallation:${shop}`);
      const now = await mediaSqlNow(tx);
      if (!visualizationsEnabled(shop) || !await storefrontInstallationActive(shop, tx, photo.createdAt))
        throw new Error("Room analysis is unavailable.");
      const retained = await tx.windowPhoto.updateMany({ where: {
        id: photo.id, ownerId: photo.ownerId, deletedAt: null, uploadStatus: "ready", owner: { revokedAt: null },
        ...unexpiredMedia(customerContentCutoff(now)),
        analysisStatus: "analyzing", analysisUsageId: usageId, analysisLeaseExpiresAt: { gt: now },
        sha256: photo.sha256, consentVersion: MEDIA_CONSENT_VERSION, analysisVersion: ROOM_ANALYSIS_VERSION,
      }, data: { analysisLeaseExpiresAt: new Date(now.getTime() + LEASE_MS) } });
      if (!retained.count) throw new Error("Room analysis claim expired.");
      await recordModelUsage(photo.conversationId, photo.id, analysisUsage(usageId, "pending"), { db: tx });
    });
    if (!await storefrontInstallationActive(shop, undefined, photo.createdAt) ||
      !visualizationsEnabled(shop) || photo.createdAt <= customerContentCutoff() || signal.aborted)
      throw new Error("Room analysis is unavailable.");
    dispatched = true;
    const observations = await analyzeRoomPhoto(bytes, {
      usageId, signal,
      onUsage: (usage) => prisma.$transaction(async (tx) => {
        await recordModelUsage(photo.conversationId, photo.id, usage, { db: tx, settleUnavailable: true });
        await settleProviderSpend(usageId, tx);
        await settleUnconfirmedProviderSpend(usageId, tx);
      }),
    });
    // A deleted, revoked or expired photo must never receive fresh observations.
    const publishedAt = await mediaSqlNow();
    const published = await prisma.windowPhoto.updateMany({ where: {
      id: photo.id, ownerId: photo.ownerId, deletedAt: null, uploadStatus: "ready",
      ...unexpiredMedia(customerContentCutoff(publishedAt)),
      owner: { revokedAt: null }, analysisStatus: "analyzing", analysisUsageId: usageId,
      sha256: photo.sha256, analysisVersion: ROOM_ANALYSIS_VERSION, analysisLeaseExpiresAt: { gt: publishedAt },
    }, data: { analysisStatus: "completed", analysisJson: JSON.stringify(observations), analysisCompletedAt: publishedAt, analysisLeaseExpiresAt: null } });
    if (!published.count) throw new Error("Room analysis could not be published.");
  } catch (error) {
    // No remote response text, image data or personal observations enter logs.
    try {
      if (dispatched) {
        await prisma.$transaction(async (tx) => {
          await recordModelUsage(photo.conversationId, photo.id, analysisUsage(usageId, "failed"), { db: tx });
          await settleProviderSpend(usageId, tx);
          await settleUnconfirmedProviderSpend(usageId, tx);
        });
      } else if (attemptMayExist) {
        // A lost acknowledgement can leave a committed pending receipt even
        // though this worker never reached the provider.
        await prisma.$transaction(async (tx) => {
          await tx.modelUsage.updateMany({
            where: { id: usageId, assistantId: photo.id, status: "pending" },
            data: { status: "failed", completedAt: new Date() },
          });
          await releaseUnsentProviderSpend(usageId, tx);
        });
      }
    } catch { console.error("[Roman] Room-analysis usage could not be saved."); }
    await prisma.windowPhoto.updateMany({ where: { id: photo.id, analysisStatus: { in: ["analyzing", "failed"] }, analysisUsageId: usageId, analysisLeaseExpiresAt: { not: null } }, data: {
      analysisStatus: "failed", analysisJson: null, analysisCompletedAt: new Date(), analysisLeaseExpiresAt: null,
    } });
  }
}
async function pump() {
  while (tasks.size < MAX_CONCURRENT) {
    const claimed = await claimAnalysis();
    if (!claimed) break;
    const { photo, usageId } = claimed;
    tasks.add(usageId);
    void runAnalysis(photo, photo.owner.shop, usageId).catch(() => {
      console.error("[Roman] Room analysis could not be saved.");
    }).finally(() => { tasks.delete(usageId); kickRoomAnalysis(); });
  }
}
/** Every instance may drain the shared SQL queue, independently of preview generation. */
export function kickRoomAnalysis(): void {
  if (pumping) { pumpAgain = true; return; }
  pumping = pump().catch(() => {
    console.error("[Roman] Room-analysis queue is temporarily unavailable.");
  }).finally(() => {
    pumping = undefined;
    if (pumpAgain) { pumpAgain = false; kickRoomAnalysis(); }
  });
}
export function startRoomAnalysisWorker(): void {
  if (timer) return;
  kickRoomAnalysis();
  timer = setInterval(kickRoomAnalysis, 10_000);
  timer.unref();
}
