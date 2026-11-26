import {
  MAX_CATALOG_RESULT_BYTES,
  catalogImageUrl,
  compactCatalogText,
  parseCatalogResult,
  type CatalogProduct,
  type CatalogQueryOutcome,
  type CatalogResult,
} from "../../../shared/catalog";
import { parseCatalogCall } from "../../../shared/catalog-tools";
import {
  CatalogRequestError,
  getProductQuery,
  invalidCatalogResponse,
  isObject,
  lookupCatalogQuery,
  requestStorefrontGraphQL,
  searchProductsQuery,
  type StorefrontCatalogContext,
} from "./storefront-graphql";

export {
  CatalogRequestError,
  type StorefrontCatalogContext,
} from "./storefront-graphql";

const productIdPattern = /^gid:\/\/shopify\/Product\/\d+$/;
const variantIdPrefix = "gid://shopify/ProductVariant/";

function imageField(value: unknown, origin: string): string | undefined {
  if (isObject(value)) return catalogImageUrl(value.url, origin);
}

function startingPrice(value: unknown): string | undefined {
  if (!isObject(value) || !isObject(value.minVariantPrice)) return;
  const { amount, currencyCode } = value.minVariantPrice;
  if (
    typeof amount !== "string" ||
    !/^\d+(?:\.\d+)?$/.test(amount) ||
    typeof currencyCode !== "string" ||
    !/^[A-Z]{3}$/.test(currencyCode)
  )
    return;
  const price = Number(amount);
  const format = new Intl.NumberFormat("en", {
    style: "currency",
    currency: currencyCode,
    currencyDisplay: "code",
  });
  const digits = format.resolvedOptions().maximumFractionDigits ?? 0;
  if (Number.isSafeInteger(Math.round(price * 10 ** digits)))
    return `From ${format.format(price)}`;
}

function projectProduct(
  node: unknown,
  origin: string,
  variantImage?: unknown,
): CatalogProduct | undefined {
  if (
    !isObject(node) ||
    typeof node.id !== "string" ||
    node.id.length > 100 ||
    !productIdPattern.test(node.id) ||
    typeof node.handle !== "string" ||
    !/^[a-z0-9-]{1,255}$/i.test(node.handle) ||
    typeof node.title !== "string" ||
    typeof node.description !== "string"
  )
    throw invalidCatalogResponse(
      "Shopify returned an invalid catalog product.",
    );

  // A Storefront API Product may exist without a public Online Store page.
  if (node.onlineStoreUrl === null) return;
  try {
    if (typeof node.onlineStoreUrl !== "string") throw new Error();
    const url = new URL(node.onlineStoreUrl);
    if (url.protocol !== "https:" || url.username || url.password)
      throw new Error();
  } catch {
    throw invalidCatalogResponse(
      "Shopify returned an invalid Online Store product URL.",
    );
  }

  const title = compactCatalogText(node.title, 200);
  if (!title)
    throw invalidCatalogResponse(
      "Shopify returned a catalog product without a title.",
    );
  if (
    !isObject(node.collections) ||
    !Array.isArray(node.collections.nodes) ||
    node.collections.nodes.length > 10
  )
    throw invalidCatalogResponse(
      "Shopify returned invalid product collections.",
    );
  const collections = node.collections.nodes.map((collection: unknown) => {
    const title =
      isObject(collection) && typeof collection.title === "string"
        ? compactCatalogText(collection.title, 100)
        : "";
    if (!title)
      throw invalidCatalogResponse(
        "Shopify returned an invalid product collection.",
      );
    return title;
  });

  // Shopify's publication URL can use a different canonical host. Keep PDP
  // navigation on the branded origin where this browser resolved the product.
  const listingVariant = node.selectedOrFirstAvailableVariant;
  const image =
    imageField(variantImage, origin) ??
    (isObject(listingVariant)
      ? imageField(listingVariant.image, origin)
      : undefined) ??
    imageField(node.featuredImage, origin);
  const priceLabel = startingPrice(node.priceRange);
  return {
    id: node.id,
    title,
    description: compactCatalogText(node.description, 2000),
    url: `${origin}/products/${node.handle}`,
    ...(image ? { imageUrl: image } : {}),
    ...(priceLabel ? { priceLabel } : {}),
    collectionTitles: [...new Set(collections)],
  };
}

function projectNode(node: unknown, needle: string, origin: string) {
  if (node === null) return;
  if (!isObject(node) || node.id !== needle)
    throw invalidCatalogResponse("Shopify returned a different catalog ID.");
  const isVariant = needle.startsWith(variantIdPrefix);
  if (node.__typename !== (isVariant ? "ProductVariant" : "Product"))
    throw invalidCatalogResponse(
      "Shopify returned an invalid catalog node type.",
    );
  return isVariant
    ? projectProduct(node.product, origin, node.image)
    : projectProduct(node, origin);
}

async function searchQuery(
  query: string,
  signal: AbortSignal,
  origin: string,
  context: StorefrontCatalogContext | undefined,
): Promise<CatalogProduct[]> {
  const { search } = await requestStorefrontGraphQL(
    searchProductsQuery,
    { query },
    signal,
    context,
  );
  if (
    !isObject(search) ||
    !Array.isArray(search.nodes) ||
    search.nodes.length > 10
  )
    throw invalidCatalogResponse(
      "Shopify returned invalid catalog search results.",
    );
  const products = new Map<string, CatalogProduct>();
  for (const node of search.nodes) {
    const product = projectProduct(node, origin);
    if (product && !products.has(product.id)) products.set(product.id, product);
  }
  return [...products.values()];
}

/** One public tool operation; independent read-only Shopify calls share a deadline. */
export async function searchProducts(
  input: readonly string[],
  signal: AbortSignal,
  context?: StorefrontCatalogContext,
): Promise<CatalogResult> {
  const {
    arguments: { queries },
  } = parseCatalogCall("search_products", { queries: input });
  signal.throwIfAborted();
  const origin = window.location.origin;
  const request = new AbortController();
  const abort = () => request.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  let timedOut = false;
  const timeout = window.setTimeout(() => {
    timedOut = true;
    request.abort(
      new DOMException("Catalog search timed out.", "TimeoutError"),
    );
  }, 20000);
  try {
    const results = await Promise.all(
      queries.map(
        async (
          query,
        ): Promise<{
          products?: CatalogProduct[];
          outcome: CatalogQueryOutcome;
        }> => {
          try {
            const products = await searchQuery(
              query,
              request.signal,
              origin,
              context,
            );
            return {
              products,
              outcome: {
                query,
                status: "succeeded",
                productIds: products.map(({ id }) => id),
              },
            };
          } catch (error) {
            signal.throwIfAborted();
            return {
              outcome: {
                query,
                status: "failed",
                productIds: [],
                error: timedOut
                  ? "timeout"
                  : error instanceof CatalogRequestError
                    ? error.code
                    : "request_failed",
                ...(!timedOut &&
                error instanceof CatalogRequestError &&
                error.retryAfterSeconds !== undefined
                  ? { retryAfterSeconds: error.retryAfterSeconds }
                  : {}),
              },
            };
          }
        },
      ),
    );
    signal.throwIfAborted();
    const unique = new Map<string, CatalogProduct>();
    for (const { products } of results)
      for (const product of products ?? [])
        if (!unique.has(product.id)) unique.set(product.id, product);
    const merged: CatalogResult = {
      products: [...unique.values()],
      messages: [],
      queries: results.map(({ outcome }) => outcome),
    };
    // Descriptions and URLs are independently bounded; the complete projection
    // also has a byte budget so multibyte catalog content cannot inflate a turn.
    const size = () =>
      new TextEncoder().encode(JSON.stringify(merged)).byteLength;
    if (size() > MAX_CATALOG_RESULT_BYTES) {
      merged.messages.push({
        type: "warning",
        code: "result_size_limit",
        text: "Catalog descriptions or optional imagery were shortened or omitted to preserve every candidate within the result size limit.",
      });
      const descriptions = merged.products.map(({ description }) =>
        Array.from(description),
      );
      const applyDescriptionFraction = (fraction: number) => {
        merged.products.forEach((product, index) => {
          const description = descriptions[index];
          product.description = description
            .slice(0, Math.floor((description.length * fraction) / 1000))
            .join("");
        });
      };
      applyDescriptionFraction(0);
      if (size() > MAX_CATALOG_RESULT_BYTES)
        for (const product of merged.products) delete product.imageUrl;
      if (size() > MAX_CATALOG_RESULT_BYTES)
        throw new Error(
          "Verified catalog product references exceed the result size limit.",
        );
      // Preserve all IDs, titles, paths and query provenance. Share the remaining
      // description budget proportionally rather than dropping the last category.
      // Code-point slices retain Unicode characters; the measured JSON byte size
      // also accounts for escaping and leaves the complete HTTP envelope bounded.
      let low = 0;
      let high = 1000;
      while (low < high) {
        const fraction = Math.ceil((low + high) / 2);
        applyDescriptionFraction(fraction);
        if (size() <= MAX_CATALOG_RESULT_BYTES) low = fraction;
        else high = fraction - 1;
      }
      applyDescriptionFraction(low);
    }
    return parseCatalogResult(merged, origin);
  } finally {
    window.clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

export async function getProduct(
  id: string,
  signal: AbortSignal,
  context?: StorefrontCatalogContext,
): Promise<CatalogResult> {
  const {
    arguments: { id: productId },
  } = parseCatalogCall("get_product", { id });
  const origin = window.location.origin;
  const { node } = await requestStorefrontGraphQL(
    getProductQuery,
    { id: productId },
    signal,
    context,
  );
  const product = projectNode(node, productId, origin);
  if (!product)
    throw new Error(
      "Shopify did not return this product. Check the ID and storefront.",
    );
  return parseCatalogResult({ products: [product], messages: [] }, origin);
}

export async function lookupCatalog(
  ids: readonly string[],
  signal: AbortSignal,
  context?: StorefrontCatalogContext,
): Promise<CatalogResult> {
  const {
    arguments: { ids: productIds },
  } = parseCatalogCall("lookup_catalog", { ids });
  const origin = window.location.origin;
  const { nodes } = await requestStorefrontGraphQL(
    lookupCatalogQuery,
    { ids: productIds },
    signal,
    context,
  );
  if (!Array.isArray(nodes) || nodes.length !== productIds.length)
    throw invalidCatalogResponse(
      "Shopify returned invalid batch catalog results.",
    );

  const products = new Map<string, CatalogProduct>();
  const variantMatches = new Set<string>();
  const messages: CatalogResult["messages"] = [];
  for (const [index, requestedId] of productIds.entries()) {
    const product = projectNode(nodes[index], requestedId, origin);
    if (!product) {
      messages.push({
        type: "info",
        code: "not_found",
        text: `Shopify did not find ${requestedId} on this storefront.`,
      });
      continue;
    }
    // Collapse product and variant requests onto one PDP. The first requested
    // variant supplies the listing image when a batch also asked for its parent.
    if (
      requestedId.startsWith(variantIdPrefix) &&
      !variantMatches.has(product.id)
    ) {
      variantMatches.add(product.id);
      products.set(product.id, product);
    } else if (!products.has(product.id)) {
      products.set(product.id, product);
    }
  }
  return parseCatalogResult(
    { products: [...products.values()], messages },
    origin,
  );
}
