import { MAX_PRODUCT_CARDS, type ProductListPart } from "./conversation";
import { parseProductPath } from "./product-path";

/** A customer's carousel selection, never authorization for a store action. */
export interface ProductChoice {
  carouselId: string;
  productId: string;
  title: string;
  productPath: string;
}

export interface ProductChoiceReference extends ProductChoice {
  voiceId?: string;
}

/** Catalogue identity recorded when a product was offered to this shopper. */
export interface DisplayedProductReference {
  id: string;
  title: string;
  /** Older carousels retain their title and ID without the canonical path. */
  productPath?: string;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isProductId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 100 && /^gid:\/\/shopify\/Product\/\d+$/.test(value);
}

export function validProductIds(value: unknown, limit = MAX_PRODUCT_CARDS): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= limit &&
    new Set(value).size === value.length &&
    value.every(isProductId)
  );
}

export function validProductRefs(
  value: unknown,
  productIds: string[],
): value is DisplayedProductReference[] {
  return (
    Array.isArray(value) &&
    value.length === productIds.length &&
    value.every((ref, index) => {
      if (!ref || typeof ref !== "object" || Array.isArray(ref) ||
          ref.id !== productIds[index] || typeof ref.title !== "string" ||
          !ref.title.length || ref.title.length > 200) return false;
      const hasPath = Object.hasOwn(ref, "productPath");
      if (Object.keys(ref).length !== (hasPath ? 3 : 2)) return false;
      if (!hasPath) return true;
      try {
        parseProductPath(ref.productPath);
        return true;
      } catch {
        return false;
      }
    })
  );
}

export function isProductListPart(value: unknown): value is ProductListPart {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const part = value as Record<string, unknown>;
  const voice = part.voiceReply;
  return (
    part.type === "products" &&
    part.version === 1 &&
    typeof part.invocationId === "string" &&
    uuid.test(part.invocationId) &&
    validProductIds(part.productIds) &&
    Object.keys(part).every((key) =>
      ["type", "version", "invocationId", "productIds", "productRefs", "voiceReply"].includes(key),
    ) &&
    (part.productRefs === undefined || validProductRefs(part.productRefs, part.productIds)) &&
    (voice === undefined ||
      (voice !== null && typeof voice === "object" && !Array.isArray(voice) &&
        Object.keys(voice).length === 2 &&
        "voiceId" in voice && typeof voice.voiceId === "string" && uuid.test(voice.voiceId) &&
        "afterSequence" in voice && typeof voice.afterSequence === "number" &&
        Number.isSafeInteger(voice.afterSequence) && voice.afterSequence >= 0))
  );
}

export function parseProductChoice(value: unknown): ProductChoice {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Choose a valid product from Roman's carousel.");
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).length !== 4 ||
    typeof input.carouselId !== "string" ||
    !uuid.test(input.carouselId) ||
    !isProductId(input.productId) ||
    typeof input.title !== "string" ||
    !input.title.trim() ||
    input.title !== input.title.trim() ||
    input.title.length > 200 ||
    /[\r\n]/.test(input.title)
  )
    throw new Error("Choose a valid product from Roman's carousel.");
  return {
    carouselId: input.carouselId,
    productId: input.productId,
    title: input.title,
    productPath: parseProductPath(input.productPath),
  };
}

export function parseProductChoiceReference(
  value: unknown,
): ProductChoiceReference {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid product choice reference.");
  const { voiceId, ...choice } = value as Record<string, unknown>;
  if (
    voiceId !== undefined &&
    (typeof voiceId !== "string" || !uuid.test(voiceId))
  )
    throw new Error("Invalid product choice reference.");
  return {
    ...parseProductChoice(choice),
    ...(voiceId !== undefined ? { voiceId } : {}),
  };
}

export function productChoiceText(choice: ProductChoice): string {
  return `I'd like the ${choice.title}.`;
}
