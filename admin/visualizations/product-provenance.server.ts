import {
  catalogAncestor,
  catalogAttribute,
  catalogElements,
  readCatalogPage,
  readCatalogProduct,
  readStorefrontQuery,
} from "../catalog-provenance.server";
import { PublicHttpsResponseError } from "../public-https.server";
import { productPagePath } from "../../shared/product-path";
import {
  classifyShopifyImage,
  DETAIL_IMAGE_ALT,
  isKnownProductDetailUrl,
  isShopifyProductAssetPath,
} from "../../shared/product-reference-rules";
import type { VisualizationReference } from "../../shared/visualizations";
import {
  ProductImageError,
  type ProductReference,
} from "./product-images.server";

const cdn = "https://cdn.shopify.com";
const excluded =
  /(?:swatch|sample|size[-_ ]?chart|diagram|guide|measure|instruction)/i;

function imageUrl(raw: unknown, origin: string) {
  if (
    typeof raw !== "string" ||
    !raw ||
    raw.length > 2048 ||
    /[\s\\]/u.test(raw)
  )
    return;
  const url = URL.parse(raw, origin);
  if (
    !url ||
    (url.origin !== origin && url.origin !== cdn) ||
    url.username ||
    url.password ||
    url.hash ||
    !isShopifyProductAssetPath(url)
  )
    return;
  return url;
}

function identity(url: URL) {
  const canonical = new URL(url);
  const widths = canonical.searchParams.getAll("width");
  if (widths.length === 1 && /^\d+$/.test(widths[0]))
    canonical.searchParams.delete("width");
  return canonical.href;
}

function record(input: unknown): Record<string, unknown> | undefined {
  if (input && typeof input === "object" && !Array.isArray(input))
    return input as Record<string, unknown>;
}

function title(input: unknown, maximum: number) {
  if (
    typeof input === "string" &&
    input.length <= maximum &&
    !/\p{Cc}/u.test(input)
  )
    return input.trim() || undefined;
}

function variantId(input: unknown) {
  const value =
    typeof input === "number" && Number.isSafeInteger(input)
      ? String(input)
      : input;
  if (typeof value === "string" && /^[1-9]\d{0,19}$/.test(value)) return value;
}

const previewProductQuery = `
  query RomanPreviewProduct($handle: String!) {
    product(handle: $handle) {
      handle
      title
      images(first: 100) { nodes { url altText } }
      variants(first: 250) { nodes { id title image { url altText } } }
    }
  }
`;

async function readPublishedProduct(origin: string, path: string, signal: AbortSignal) {
  try {
    return { product: record(await readCatalogProduct({ origin, path, signal })), api: false };
  } catch (error) {
    if (!(error instanceof PublicHttpsResponseError) || error.status !== 403)
      throw error;
  }

  const data = record(await readStorefrontQuery(origin, previewProductQuery, {
    handle: path.slice("/products/".length),
  }, signal));
  const product = record(data?.product);
  const images = record(product?.images)?.nodes;
  const variants = record(product?.variants)?.nodes;
  if (!product || !Array.isArray(images) || !Array.isArray(variants))
    throw new Error("The Storefront API returned no published product.");
  return {
    api: true,
    product: {
      handle: product.handle,
      title: product.title,
      images: [],
      media: images.map((value) => {
        const image = record(value);
        return { media_type: "image", src: image?.url, alt: image?.altText };
      }),
      variants: variants.map((value) => {
        const variant = record(value);
        const image = record(variant?.image);
        return {
          id: typeof variant?.id === "string"
            ? /^gid:\/\/shopify\/ProductVariant\/([1-9]\d{0,19})$/.exec(variant.id)?.[1]
            : undefined,
          title: variant?.title,
          featured_image: image && { src: image.url, alt: image.altText },
        };
      }),
    },
  };
}

type EvidenceInput = {
  origin: string;
  path: string;
  requestedTitle?: string;
  requestedVariant?: string;
  selected: readonly VisualizationReference[];
  signal: AbortSignal;
};

/** Re-read the shop's published product and use only its own evidence for provider input. */
export async function verifyVisualizationProduct(input: EvidenceInput) {
  const { origin, path, signal, requestedTitle, requestedVariant } = input;
  try {
    const { product, api } = await readPublishedProduct(origin, path, signal);
    const productTitle = title(product?.title, 500);
    if (
      !product ||
      !productTitle ||
      product.handle !== path.slice("/products/".length)
    )
      throw new Error("The storefront returned a different product.");
    const variants = Array.isArray(product.variants)
      ? product.variants.map(record)
      : [];
    if (variants.length > 250) throw new Error("Too many product variants.");
    const knownVariants = variants.flatMap((variant) => {
      const id = variantId(variant?.id);
      const label = title(variant?.title, 200);
      if (!id || !label) return [];
      const combined =
        label === "Default Title" ||
        productTitle.toLowerCase().includes(label.toLowerCase())
          ? productTitle
          : `${productTitle} — ${label}`;
      return [
        {
          id,
          title: combined,
          featured:
            record(variant?.featured_image)?.src ?? variant?.featured_image,
          featuredAlt: record(variant?.featured_image)?.alt,
        },
      ];
    });
    const matched = requestedVariant
      ? knownVariants.find(({ id }) => id === requestedVariant)
      : knownVariants.find(({ title }) => title === requestedTitle);
    if (requestedVariant && !matched)
      throw new Error("The product does not contain the selected variant.");
    const generationTitle = title(matched?.title, 500) ?? productTitle;
    const selected = input.selected.map(({ url }) => imageUrl(url, origin));
    if (selected.some((url) => !url)) throw new Error("Invalid product image.");

    const published = new Map<string, ProductReference>();
    const add = (raw: unknown, rawAlt?: unknown) => {
      const url = imageUrl(raw, origin);
      const alt = title(rawAlt, 200) ?? "";
      const file = url?.pathname.split("/").at(-1) ?? "";
      if (
        !url ||
        isKnownProductDetailUrl(url) ||
        excluded.test(file) ||
        /^ndhr_/i.test(file) ||
        excluded.test(alt) ||
        DETAIL_IMAGE_ALT.test(alt)
      )
        return;
      const role = classifyShopifyImage({ url: url.href, alt });
      if (role === "detail") return;
      const key = identity(url);
      if (!published.has(key) || role === "installation")
        published.set(key, { url: url.href, role });
    };
    add(matched?.featured, matched?.featuredAlt);
    if (Array.isArray(product.images))
      for (const raw of product.images) add(raw);
    if (Array.isArray(product.media))
      for (const value of product.media) {
        const media = record(value);
        if (media?.media_type === "image") add(media.src, media.alt);
      }

    const keys = selected.map((url) => identity(url!));
    if (!api && keys.some((key) => !published.has(key))) {
      // Some installations render variant imagery directly in the primary
      // theme gallery rather than returning it in the Ajax product media.
      const page = await readCatalogPage({
        origin,
        path,
        signal,
        variantId: matched?.id,
      });
      const primary = [...catalogElements(page.document)].filter((node) => {
        if (
          node.tagName !== "main-product" ||
          catalogAttribute(node, "update-url") !== "true" ||
          catalogAttribute(node, "data-product-card") !== undefined ||
          catalogAttribute(node, "section-id") === "product-card" ||
          !catalogAncestor(node, (ancestor) => ancestor.tagName === "main")
        )
          return false;
        const href = catalogAttribute(node, "product-url") ?? "";
        const url = URL.parse(href, page.url);
        return url?.origin === origin && productPagePath(url.pathname) === path;
      });
      if (primary.length === 1) {
        const root = primary[0];
        for (const node of catalogElements(root)) {
          if (
            node.tagName !== "img" ||
            catalogAttribute(node, "data-feature-option-slide-image") !==
              undefined ||
            catalogAncestor(node, (item) => item.tagName === "main-product") !==
              root ||
            !catalogAncestor(
              node,
              (item) =>
                catalogAttribute(item, "data-main-product-media-gallery") !==
                undefined,
            ) ||
            catalogAncestor(
              node,
              (item) =>
                catalogAttribute(item, "data-feature-option-slide-holder") !==
                undefined,
            )
          )
            continue;
          add(catalogAttribute(node, "src"), catalogAttribute(node, "alt"));
        }
      }
    }
    const references = [...new Set(keys)].map((key) => published.get(key));
    const verified = references.filter((item) => item !== undefined);
    // Theme-generated derivatives absent from Shopify cannot be identified
    // by filename or origin alone. An independently verified installation
    // photo can still render the exact product without those derivatives.
    if (!verified.length || (verified.length !== references.length &&
      (!api || !verified.some(({ role }) => role === "installation"))))
      throw new Error(
        "A selected image does not belong to the published product.",
      );
    return {
      productTitle: generationTitle,
      references: verified,
    };
  } catch {
    signal.throwIfAborted();
    throw new ProductImageError(
      "catalog_provenance",
      "The selected images could not be verified for this product.",
    );
  }
}
