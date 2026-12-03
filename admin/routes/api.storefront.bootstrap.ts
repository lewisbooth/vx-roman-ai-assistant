import type { LoaderFunctionArgs } from "react-router";
import { measureAdmission } from "../conversations/admission-metrics.server";
import {
  authorizeGallery,
  galleryTokenHash,
  linkAuthorizedGalleryConversation,
} from "../visualizations/auth.server";
import {
  authenticateBootstrap,
  authorizeStorefrontCredential,
} from "../conversations/auth.server";
import { legacyRomanProfileToken } from "../quota/repository.server";
import {
  bootstrapInput,
  handleJsonRequest,
  readJsonObject,
} from "../conversations/http.server";
import {
  bindRestoredShopperProfile,
  conversationApiBaseUrl,
  createConversation,
  getSnapshot,
} from "../conversations/repository.server";

function handle({ request }: LoaderFunctionArgs) {
  return handleJsonRequest(request, "POST", async () => {
    const { shop, origin } = await authenticateBootstrap(request);
    const input = bootstrapInput(await readJsonObject(request));
    return measureAdmission(input.conversationId ? "chat_resume" : "chat_start", shop, async () => {
      const gallery = input.gallery
        ? await authorizeGallery(
            input.gallery.ownerId,
            input.gallery.token,
            origin,
            shop,
          )
        : undefined;
      if (!input.conversationId) {
        // Previous storefront bundles already share the authenticated gallery across tabs.
        const sessionToken = input.sessionToken ?? (input.gallery && legacyRomanProfileToken(galleryTokenHash(input.gallery.token)));
        return createConversation(shop, origin, gallery?.id, sessionToken);
      }
      const credential = await authorizeStorefrontCredential(
        input.conversationId,
        input.token,
        origin,
        shop,
      );
      if (gallery)
        await linkAuthorizedGalleryConversation(gallery, credential);
      if (input.sessionToken && !credential.romanProfileId && credential.status === "active")
        await bindRestoredShopperProfile(credential, input.sessionToken);
      return {
        conversationId: credential.id,
        token: input.token,
        expiresAt: credential.expiresAt.toISOString(),
        apiBaseUrl: conversationApiBaseUrl(),
        conversation: await getSnapshot(credential.id),
      };
    });
  });
}

export { handle as loader, handle as action };
