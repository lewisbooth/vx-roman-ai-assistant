import type { Prisma } from "@prisma/client";
import { MAX_CATALOG_CANDIDATES } from "../../shared/catalog";
import type { ProductGuideKind } from "../../shared/product-guides";
import { MAX_PRODUCT_CARDS } from "../../shared/conversation";
import type { QuestionSelection } from "../../shared/questions";
import type { BoundLibrarySource } from "../guides/library.server";
import type { PhotoPresentation } from "../../shared/visualizations";
import { validProductIds, validProductRefs, type DisplayedProductReference } from "../../shared/product-choice";
import { ConversationError } from "./errors.server";

export type WindowPresentation = PhotoPresentation & { callId: string };

export interface QuestionPresentation extends QuestionSelection {
  callId: string;
  /** Required for measurement inputs; supplied from verified original guides. */
  sourceCallId?: string;
  /** General guidance remains distinct from a product-owned PDF receipt. */
  librarySource?: BoundLibrarySource;
}

/** Server-owned original-file cache receipt; never accepted from model arguments. */
export interface CachedGuideSource {
  sourceCallId: string;
  sourceAssistantId: string;
  productPath: string;
  expiresAt: number;
  kinds: ProductGuideKind[];
}

export interface ProductPresentation {
  callId: string;
  productIds: string[];
  productRefs: DisplayedProductReference[];
}

export function parseProductSelection(input: unknown): string[] {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Product selection must be an object.");
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).length !== 1 ||
    !validProductIds(value.productIds) ||
    value.productIds.length < 1
  )
    throw new Error(
      `Select one to ${MAX_PRODUCT_CARDS} distinct Shopify Product IDs.`,
    );
  return [...value.productIds];
}

export async function validateProductPresentation(
  transaction: Prisma.TransactionClient,
  { conversationId, assistantId, presentation, questionCallId }: {
    conversationId: string;
    assistantId: string;
    presentation: ProductPresentation;
    questionCallId?: string;
  },
): Promise<ProductPresentation> {
  let productIds: string[];
  try {
    productIds = parseProductSelection({ productIds: presentation.productIds });
  } catch {
    throw new ConversationError(400, "Invalid product selection.");
  }
  if (typeof presentation.callId !== "string" || !presentation.callId || presentation.callId.length > 200)
    throw new ConversationError(400, "Invalid product presentation call ID.");
  if (presentation.callId !== questionCallId)
    throw new ConversationError(400, "Product cards and the final question must belong to the same terminal response.");

  const receipts = await transaction.toolInvocation.findMany({
    where: {
      conversationId,
      assistantId,
      status: "complete",
      name: { in: ["search_products", "get_product", "lookup_catalog"] },
      OR: [{ error: null }, { error: "" }],
    },
    select: { productIdsJson: true },
  });
  const available = new Set(receipts.flatMap((receipt) => {
    const ids: unknown = JSON.parse(receipt.productIdsJson ?? "[]");
    if (!validProductIds(ids, MAX_CATALOG_CANDIDATES))
      throw new Error("Invalid stored catalog references.");
    return ids;
  }));
  if (productIds.some((id) => !available.has(id)))
    throw new ConversationError(400, "Product cards must come from this reply's successful catalog lookups.");
  if (!validProductRefs(presentation.productRefs, productIds))
    throw new ConversationError(400, "Invalid product card references.");
  return { ...presentation, productIds };
}
