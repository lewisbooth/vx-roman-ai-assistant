import type { ConversationMessage } from "../../shared/conversation";
import { productPagePath } from "../../shared/product-path";

type PageMessage = Pick<ConversationMessage, "id" | "role" | "status" | "parts">;
type ProductVisit = { productPath: string; pageId: string };

/** Walk backwards to the first observation in the uninterrupted product visit. */
export function scanProductVisit(messages: readonly PageMessage[], newer?: ProductVisit) {
  let page = newer;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "context" || message.status !== "complete") continue;
    for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex--) {
      const part = message.parts[partIndex];
      if (part.type !== "page_view" && part.type !== "navigation") continue;
      const productPath = productPagePath(part.path);
      if (!productPath || (page && page.productPath !== productPath))
        return { page, boundary: true };
      page = { productPath, pageId: message.id };
    }
  }
  return { page, boundary: false };
}

export function latestProductPage(
  messages: readonly PageMessage[],
): { productPath: string; pageId: string } | undefined {
  return scanProductVisit(messages).page;
}
