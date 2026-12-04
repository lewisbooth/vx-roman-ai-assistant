import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { ConversationError } from "../conversations/errors.server";
import { assertPendingAssistant } from "../conversations/transaction.server";
import { customerContentCutoff, unexpiredMedia } from "../retention/cutoff.server";
import {
  isMediaId,
  parsePhotoPresentation,
  windowTitle,
  type PhotoPresentation,
} from "../../shared/visualizations";
import { productPagePath } from "../../shared/product-path";
import { visualizationsEnabled } from "./config.server";
import { ownedJob, ownedPhoto, renameWindow, selectWindow } from "./repository.server";
import { startVisualization } from "./jobs.server";
import { photoDto, photoAnalysisFacts } from "./photo-metadata.server";
import { safeMediaFailure } from "./diagnostics.server";

import { isVisualizationTool } from "./tool-definitions";

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, keys: string[]) {
  if (
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !(key in value))
  )
    throw new ConversationError(400, "Invalid photo tool arguments.");
}

/** Private domain operations never enter the browser executor's operation guard. */
export async function createVisualizationTurn(
  conversationId: string,
  assistantId: string,
  signal: AbortSignal,
) {
  if (!visualizationsEnabled()) return undefined;
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: {
      shop: true,
      origin: true,
      status: true,
      galleryOwnerId: true,
      selectedWindowPhotoId: true,
      galleryOwner: { select: { createdAt: true, revokedAt: true } },
    },
  });
  if (
    !conversation ||
    !visualizationsEnabled(conversation.shop) ||
    conversation.status !== "active" ||
    !conversation.galleryOwnerId ||
    !conversation.galleryOwner ||
    conversation.galleryOwner.revokedAt ||
    conversation.galleryOwner.createdAt <= customerContentCutoff()
  )
    return undefined;
  const owner = {
    id: conversation.galleryOwnerId,
    shop: conversation.shop,
    origin: conversation.origin,
  };
  const assertOwner = (tx: Prisma.TransactionClient) => assertPendingAssistant(tx, conversationId, assistantId);
  const withOwner = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) =>
    prisma.$transaction(async (tx) => {
      await assertOwner(tx);
      return work(tx);
    });
  const verified = new Set<string>();
  if (conversation.selectedWindowPhotoId)
    verified.add(conversation.selectedWindowPhotoId);
  let calls = 0;
  const validatePresentation = async (
    input: unknown,
  ): Promise<PhotoPresentation | null> => {
    const selection = parsePhotoPresentation(input);
    if (selection?.kind === "windows") {
      if (selection.windowIds.some((id) => !verified.has(id)))
        throw new Error(
          "Present only saved photo IDs verified by list_windows in this turn or the current selected window.",
        );
      const count = await prisma.windowPhoto.count({
        where: {
          ownerId: owner.id,
          id: { in: selection.windowIds },
          uploadStatus: "ready",
          deletedAt: null,
          owner: { revokedAt: null, ...unexpiredMedia() },
          ...unexpiredMedia(),
        },
      });
      if (count !== selection.windowIds.length)
        throw new Error(
          "A selected photo is no longer available. Use current saved photos.",
        );
    }
    return selection;
  };
  return {
    allows: () => calls < 4 && !signal.aborted,
    validatePresentation,
    async execute(
      callId: string,
      name: string,
      raw: unknown,
    ): Promise<unknown> {
      signal.throwIfAborted();
      if (!isVisualizationTool(name) || ++calls > 4)
        throw new Error("Roman reached the photo tool budget for this reply.");
      if (!callId || callId.length > 200 || !object(raw))
        throw new ConversationError(400, "Invalid photo tool request.");
      const active = await prisma.conversation.findFirst({
        where: {
          id: conversationId,
          status: "active",
          galleryOwnerId: owner.id,
          galleryOwner: { revokedAt: null, ...unexpiredMedia() },
        },
      });
      if (!active)
        throw new ConversationError(
          409,
          "This photo request belongs to an ended chat.",
        );
      const { receipt, replay } = await withOwner(async (tx) => {
        const previous = await tx.toolInvocation.findUnique({
          where: { conversationId_providerCallId: { conversationId, providerCallId: callId } },
        });
        if (previous) return { receipt: previous, replay: true };
        const receipt = await tx.toolInvocation.create({
          data: {
            id: randomUUID(),
            conversationId,
            assistantId,
            providerCallId: callId,
            name,
            argumentsJson: JSON.stringify(raw),
          },
        });
        return { receipt, replay: false };
      });
      if (replay) {
        if (
          receipt.assistantId !== assistantId ||
          receipt.name !== name ||
          receipt.argumentsJson !== JSON.stringify(raw)
        )
          throw new ConversationError(409, "This photo request has changed.");
        if (receipt.status === "complete" && receipt.resultJson) {
          const result = JSON.parse(receipt.resultJson);
          if (name === "list_windows" && Array.isArray(result.windows)) {
            // Replays must not resurrect deleted photos or stale analysis.
            const photos = await prisma.windowPhoto.findMany({ where: {
              id: { in: result.windows.map((photo: { id: string }) => photo.id).filter(isMediaId) },
              ownerId: owner.id, uploadStatus: "ready", deletedAt: null,
              owner: { revokedAt: null },
              ...unexpiredMedia(),
            } });
            result.windows = photos.map((photo) => ({ ...photoDto(photo), analysis: photoAnalysisFacts(photo) }));
            for (const photo of result.windows) verified.add(photo.id);
          } else if (name === "create_visualization") {
            await ownedJob(owner.id, result.id);
          } else if (name === "select_window" || name === "rename_window") {
            await ownedPhoto(owner.id, result.id);
          }
          return result;
        }
        return {
          error:
            receipt.error ??
            "The earlier photo request's result is unconfirmed. It was not repeated.",
        };
      }
      let previewAcceptedAt: number | undefined;
      try {
        let result: unknown;
        if (name === "list_windows") {
          exact(raw, ["query", "cursor"]);
          if (
            (raw.query !== null &&
              (typeof raw.query !== "string" || raw.query.length > 100)) ||
            (raw.cursor !== null && !isMediaId(raw.cursor))
          )
            throw new ConversationError(
              400,
              "Send a valid window title query and photo cursor.",
            );
          const cursor = raw.cursor
            ? await ownedPhoto(owner.id, raw.cursor as string)
            : undefined;
          const where = {
            ownerId: owner.id,
            uploadStatus: "ready",
            deletedAt: null,
            owner: { revokedAt: null },
            ...unexpiredMedia(),
            ...(raw.query
              ? { title: { contains: (raw.query as string).trim() } }
              : {}),
          };
          const [photos, total] = await Promise.all([
            prisma.windowPhoto.findMany({
              where: {
                ...where,
                ...(cursor
                  ? {
                      OR: [
                        { createdAt: { lt: cursor.createdAt } },
                        { createdAt: cursor.createdAt, id: { lt: cursor.id } },
                      ],
                    }
                  : {}),
              },
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 11,
            }),
            prisma.windowPhoto.count({ where }),
          ]);
          const windows = photos.slice(0, 10).map((photo) => ({ ...photoDto(photo), analysis: photoAnalysisFacts(photo) }));
          for (const photo of windows) verified.add(photo.id);
          result = {
            windows,
            total,
            nextCursor: photos.length > 10 ? windows.at(-1)!.id : null,
          };
        } else {
          const id = raw.windowId;
          if (!isMediaId(id) || !verified.has(id))
            throw new ConversationError(
              400,
              "Use a known saved window from current application state or list_windows first.",
            );
          if (name === "select_window") {
            exact(raw, ["windowId", "title"]);
            result = await selectWindow(owner.id, conversationId, id, windowTitle(raw.title), assertOwner);
          } else if (name === "rename_window") {
            exact(raw, ["windowId", "title", "revision"]);
            const title = windowTitle(raw.title);
            if (!Number.isSafeInteger(raw.revision) || Number(raw.revision) < 1)
              throw new ConversationError(400, "Use the image revision from its current metadata.");
            result = await renameWindow(owner.id, id, title, raw.revision as number, { conversationId, assertOwner });
          } else {
            exact(raw, ["windowId", "productPath"]);
            const productPath = typeof raw.productPath === "string" ? productPagePath(raw.productPath) : undefined;
            if (productPath === undefined || productPath !== raw.productPath)
              throw new ConversationError(400, "Send the active product path.");
            result = await startVisualization(owner, conversationId, {
              requestId: receipt.id,
              windowId: id,
              productPath,
            }, assertOwner);
            previewAcceptedAt = performance.now();
          }
        }
        await withOwner((tx) => tx.toolInvocation.update({
          where: { id: receipt.id },
          data: {
            status: "complete",
            resultJson: JSON.stringify(result),
            completedAt: new Date(),
          },
        }));
        return result;
      } catch (error) {
        if (previewAcceptedAt !== undefined && !(error instanceof ConversationError)) {
          console.warn("[Roman] Accepted preview receipt could not be finalized.", {
            requestId: receipt.id, elapsedMs: Math.round(performance.now() - previewAcceptedAt),
            ...safeMediaFailure(error),
          });
        }
        const message =
          error instanceof ConversationError
            ? error.message
            : signal.aborted
              ? "The photo request was interrupted; its result may already have been saved."
              : "The photo request could not be completed.";
        await withOwner((tx) => tx.toolInvocation.update({
          where: { id: receipt.id },
          data: { status: "failed", error: message, completedAt: new Date() },
        }));
        signal.throwIfAborted();
        return { error: message };
      }
    },
  };
}
export type VisualizationTurn = NonNullable<
  Awaited<ReturnType<typeof createVisualizationTurn>>
>;
