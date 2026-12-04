import type { ActionFunctionArgs } from "react-router";
import { measureAdmission } from "../conversations/admission-metrics.server";
import { authenticateBootstrap } from "../conversations/auth.server";
import { handleJsonRequest, readJsonObject } from "../conversations/http.server";
import { ConversationError } from "../conversations/errors.server";
import { authorizeGallery, createGalleryOwner, RevokedGalleryError } from "../visualizations/auth.server";
import { gallerySnapshot } from "../visualizations/repository.server";

export function action({ request }: ActionFunctionArgs) {
  return handleJsonRequest(request, "POST", async () => {
    const { shop, origin } = await authenticateBootstrap(request);
    const body = await readJsonObject(request);
    const keys = Object.keys(body);
    let credential;
    if (!keys.length) {
      credential = await measureAdmission("gallery_start", shop, () => createGalleryOwner(shop, origin));
    } else if (keys.length === 2 && typeof body.ownerId === "string" && typeof body.token === "string") {
      const { ownerId, token } = body;
      try {
        await measureAdmission("gallery_resume", shop, () => authorizeGallery(ownerId, token, origin, shop));
      } catch (error) {
        if (!(error instanceof RevokedGalleryError)) throw error;
        throw new ConversationError(410, "This Gallery was closed.");
      }
      credential = { ownerId: body.ownerId, token: body.token, apiBaseUrl: `${new URL(process.env.SHOPIFY_APP_URL!).origin}/api/gallery` };
    } else throw new ConversationError(400, "Send an empty object or your saved gallery credential.");
    return { credential, gallery: await gallerySnapshot(credential.ownerId) };
  });
}
