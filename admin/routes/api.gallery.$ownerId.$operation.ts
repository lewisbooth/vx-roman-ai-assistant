import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { visualizationsEnabled } from "../visualizations/config.server";
import { ImageValidationError } from "../visualizations/image.server";
import { beginGalleryTransfer, MAX_UPLOAD_BODY_BYTES } from "../visualizations/transfers.server";
import { unexpiredMedia, unexpiredPreview } from "../retention/cutoff.server";
import { measureAdmission } from "../conversations/admission-metrics.server";
import prisma from "../db.server";
import { handleJsonRequest, readJsonObject } from "../conversations/http.server";
import { ConversationError } from "../conversations/errors.server";
import { authenticateGallery, forgetGallery, linkGalleryConversation } from "../visualizations/auth.server";
import { deleteVisualization, deleteWindow, gallerySnapshot, jobDto, ownedJob, productVisualizations, renameWindow, saveWindow, selectWindow, uploadStatus, checkGalleryUploadAdmission } from "../visualizations/repository.server";
import { photoDto } from "../visualizations/photo-metadata.server";
import { claimPreparation, completePreparation, startVisualization } from "../visualizations/jobs.server";
import { GALLERY_UPLOAD_CHAT_HEADER, isMediaId, type VisualizationPreparation } from "../../shared/visualizations";

const string = (body: Record<string, unknown>, key: string) => {
  if (typeof body[key] !== "string") throw new ConversationError(400, `A ${key} is required.`);
  return body[key] as string;
};
const uploadHeader = (operation?: string) => operation === "upload" ? GALLERY_UPLOAD_CHAT_HEADER : undefined;
export function loader({ request, params }: LoaderFunctionArgs) {
  return handleJsonRequest(request, "GET", async () => {
    const owner = await authenticateGallery(request, params.ownerId);
    const query = new URL(request.url).searchParams;
    switch (params.operation) {
      case "list": return gallerySnapshot(owner.id, query.get("windowsCursor"), query.get("jobsCursor"));
      case "product-visualizations": return productVisualizations(owner.id, query.get("productPath"));
      case "job": return jobDto(await ownedJob(owner.id, query.get("id") ?? ""));
      case "upload-status": return uploadStatus(owner.id, query.get("requestId") ?? "");
      case "request-status": {
        const job = await prisma.visualizationJob.findFirst({ where: { ownerId: owner.id, requestId: query.get("requestId") ?? "", deletedAt: null, ...unexpiredPreview() } });
        return { job: job ? jobDto(job) : null };
      }
      default: throw new ConversationError(404, "Gallery operation not found.");
    }
  }, 200, uploadHeader(params.operation));
}
export function action({ request, params }: ActionFunctionArgs) {
  return handleJsonRequest(request, "POST", async () => {
    const owner = await authenticateGallery(request, params.ownerId);
    if (params.operation === "upload") {
      if (!visualizationsEnabled(owner.shop))
        throw new ConversationError(503, "Image uploads are currently unavailable.");
      const [id, token, extra] = (request.headers.get(GALLERY_UPLOAD_CHAT_HEADER) ?? "").split(".");
      if (!id || !token || extra !== undefined)
        throw new ConversationError(401, "Refresh the storefront and reopen Roman to upload photos.");
      const conversationId = await linkGalleryConversation(owner, id, token);
      const transfer = beginGalleryTransfer(owner, "upload");
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]);
      try {
        await checkGalleryUploadAdmission(owner, conversationId);
        const form = await readPhotoForm(request, signal);
        const fields = ["requestId", "title", "consent", "photo"];
        if ([...form.keys()].length !== fields.length || fields.some((key) => form.getAll(key).length !== 1))
          throw new ConversationError(400, "Send one photo and its window details.");
        const requestId = form.get("requestId");
        const title = form.get("title");
        const photo = form.get("photo");
        if (typeof requestId !== "string" || typeof title !== "string" || !(photo instanceof File))
          throw new ConversationError(400, "Choose a room photo and enter its window details.");
        return await saveWindow(owner, conversationId, {
          requestId, title, consent: form.get("consent") === "true",
          bytes: Buffer.from(await photo.arrayBuffer()), contentType: photo.type, signal,
        });
      } catch (error) {
        if (signal.aborted) throw new ConversationError(400, "The photo upload was interrupted or timed out.");
        if (error instanceof ImageValidationError)
          throw new ConversationError(error.code === "image_processing_busy" ? 429 : 400, error.message);
        throw error;
      } finally {
        transfer.release();
      }
    }
    const body = await readJsonObject(request);
    switch (params.operation) {
      case "references": {
        const ids = (key: string) => {
          const value = body[key];
          if (!Array.isArray(value) || value.length > 24 || !value.every(isMediaId)) throw new ConversationError(400, "Send up to 24 private media IDs.");
          return value as string[];
        };
        const windowIds = ids("windowIds");
        const jobIds = ids("jobIds");
        const [windows, jobs] = await Promise.all([
          windowIds.length ? prisma.windowPhoto.findMany({ where: { ownerId: owner.id, id: { in: windowIds }, deletedAt: null, uploadStatus: "ready", ...unexpiredMedia() } }) : [],
          jobIds.length ? prisma.visualizationJob.findMany({ where: { ownerId: owner.id, id: { in: jobIds }, deletedAt: null, ...unexpiredPreview() } }) : [],
        ]);
        return { windows: windows.map(photoDto), visualizations: jobs.map(jobDto) };
      }
      case "link": return { conversationId: await linkGalleryConversation(owner, string(body, "conversationId"), string(body, "conversationToken")) };
      case "forget": {
        if (Object.keys(body).length) throw new ConversationError(400, "Send an empty object.");
        await forgetGallery(owner);
        return { closed: true };
      }
      case "select": {
        const conversationId = await linkGalleryConversation(owner, string(body, "conversationId"), string(body, "conversationToken"));
        return selectWindow(owner.id, conversationId, string(body, "windowId"));
      }
      case "rename": return renameWindow(owner.id, string(body, "windowId"), string(body, "title"), body.revision as number);
      case "delete-window": await deleteWindow(owner.id, string(body, "windowId")); return { deleted: true };
      case "delete-job": await deleteVisualization(owner.id, string(body, "jobId")); return { deleted: true };
      case "start":
      case "retry": {
        const conversationId = await linkGalleryConversation(owner, string(body, "conversationId"), string(body, "conversationToken"));
        const requestId = string(body, "requestId");
        return measureAdmission("preview", owner.shop, () => startVisualization(owner, conversationId, params.operation === "retry"
          ? { requestId, retryJobId: string(body, "jobId") }
          : { requestId, windowId: string(body, "windowId"), productPath: string(body, "productPath"), targetDescription: body.targetDescription as string | undefined }));
      }
      case "claim": return claimPreparation(owner.id, string(body, "jobId"), string(body, "clientId"));
      case "prepare": return completePreparation(owner, string(body, "jobId"), string(body, "claimToken"), body.preparation as VisualizationPreparation | undefined, body.error as string | undefined);
      default: throw new ConversationError(404, "Gallery operation not found.");
    }
  }, 200, uploadHeader(params.operation));
}
async function readPhotoForm(request: Request, deadline: AbortSignal) {
  const limit = MAX_UPLOAD_BODY_BYTES;
  const type = request.headers.get("Content-Type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data;") || !request.body) throw new ConversationError(400, "A multipart room photo is required.");
  const declared = request.headers.get("Content-Length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new ConversationError(400, "This photo is too large.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let rejectTimeout: (error: Error) => void = () => undefined;
  const timedOut = new Promise<never>((_, reject) => { rejectTimeout = reject; });
  const abort = () => rejectTimeout(new ConversationError(400, "The photo upload timed out."));
  deadline.addEventListener("abort", abort, { once: true });
  try {
    deadline.throwIfAborted();
    for (;;) {
      const chunk = await Promise.race([reader.read(), timedOut]);
      if (chunk.done) break;
      length += chunk.value.length;
      if (length > limit) throw new ConversationError(400, "This photo is too large.");
      chunks.push(chunk.value);
    }
    const body = Buffer.concat(chunks, length);
    try { return await new Response(body, { headers: { "Content-Type": type } }).formData(); }
    catch { throw new ConversationError(400, "The photo upload could not be read."); }
  } finally { deadline.removeEventListener("abort", abort); void reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
