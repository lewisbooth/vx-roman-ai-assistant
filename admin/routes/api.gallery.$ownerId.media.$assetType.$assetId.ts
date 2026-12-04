import type { LoaderFunctionArgs } from "react-router";
import { authenticateGallery } from "../visualizations/auth.server";
import { readGalleryAsset } from "../visualizations/repository.server";
import { beginGalleryTransfer, galleryImageBody } from "../visualizations/transfers.server";
import { allowedOrigin } from "../conversations/auth.server";
import { ConversationError } from "../conversations/errors.server";
import { isMediaId } from "../../shared/visualizations";

export async function loader({ request, params }: LoaderFunctionArgs) {
  const headers = new Headers({ "Cache-Control": "private, no-store", "Content-Type": "image/jpeg", "X-Content-Type-Options": "nosniff", Vary: "Origin" });
  const origin = allowedOrigin(request);
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "GET, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Authorization");
  }
  if (request.method === "OPTIONS" && origin) return new Response(null, { status: 204, headers });
  if (request.method !== "GET") {
    headers.set("Allow", "GET, OPTIONS");
    return new Response(null, { status: 405, headers });
  }

  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20_000)]);
  try {
    const { ownerId, assetType, assetId } = params;
    const owner = await authenticateGallery(request, ownerId);
    if (!isMediaId(assetId) || (assetType !== "window" && assetType !== "before" && assetType !== "result"))
      throw new ConversationError(404, "This image is no longer available.");
    const transfer = beginGalleryTransfer(owner, "download");
    try {
      const asset = await readGalleryAsset(owner.id, assetType, assetId, signal);
      // A Gallery can expire, be revoked, or lose installation access during the read.
      await authenticateGallery(request, ownerId);
      signal.throwIfAborted();
      transfer.recordBytes(asset.bytes.length);
      headers.set("Content-Length", String(asset.bytes.length));
      return new Response(galleryImageBody(asset.bytes, signal, transfer.release), { headers });
    } catch (error) {
      transfer.release();
      throw error;
    }
  } catch (error) {
    return new Response(null, { status: error instanceof ConversationError ? error.status : signal.aborted ? 503 : 500, headers });
  }
}
