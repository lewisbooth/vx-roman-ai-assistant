export const STOREFRONT_GRAPHQL_PATH = "/api/2026-07/graphql.json";

export interface CatalogProduct {
  id: string;
  title: string;
  description: string;
  url: string;
  imageUrl?: string;
  priceLabel?: string;
  /** Supplied collection labels may be partial; absence is not a fitting verdict. */
  collectionTitles?: string[];
}

export interface CatalogMessage {
  type: "info" | "warning";
  code?: string;
  text: string;
}

export const MAX_CATALOG_CANDIDATES = 30;
export const MAX_CATALOG_RESULT_BYTES = 120 * 1024;

const catalogQueryErrors = [
  "request_failed",
  "invalid_response",
  "timeout",
  "rate_limited",
  "unauthorized",
  "service_unavailable",
] as const;
export type CatalogQueryError = (typeof catalogQueryErrors)[number];

export function isCatalogQueryError(value: unknown): value is CatalogQueryError {
  return catalogQueryErrors.some((error) => error === value);
}

export function isCatalogRetryAfterSeconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export interface CatalogQueryOutcome {
  query: string;
  status: "succeeded" | "failed";
  productIds: string[];
  error?: CatalogQueryError;
  retryAfterSeconds?: number;
}

export interface CatalogResult {
  products: CatalogProduct[];
  messages: CatalogMessage[];
  queries?: CatalogQueryOutcome[];
}

const productId = /^gid:\/\/shopify\/Product\/\d+$/;
const codePattern = /^[a-zA-Z0-9_.-]{1,80}$/;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(path: string, expected: string): never {
  // Paths and expectations come from this validator, never from response values.
  throw new Error(
    `Shopify returned an invalid catalog response: ${path} expected ${expected}.`,
  );
}

function origin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    invalid(
      "storefrontOrigin",
      "an HTTPS origin without credentials or a path",
    );
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.origin !== value
  )
    invalid(
      "storefrontOrigin",
      "an HTTPS origin without credentials or a path",
    );
  return url.origin;
}

function productUrl(
  value: unknown,
  storefrontOrigin: string,
): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  try {
    const url = new URL(value, storefrontOrigin);
    if (
      url.origin !== storefrontOrigin ||
      url.username ||
      url.password ||
      !/^\/products\/[^/]+\/?$/.test(url.pathname)
    )
      return;
    // Cards open the product configurator; catalog query strings are unnecessary.
    return `${url.origin}${url.pathname}`;
  } catch {
    return;
  }
}

export function catalogImageUrl(
  value: unknown,
  storefrontOrigin: string,
): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  try {
    const url = new URL(value, storefrontOrigin);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      (url.origin !== storefrontOrigin &&
        url.origin !== "https://cdn.shopify.com")
    )
      return;
    return url.href;
  } catch {
    return;
  }
}

export function compactCatalogText(value: string, limit: number): string {
  return (
    value
      // eslint-disable-next-line no-control-regex -- Strip non-printing catalog data before display.
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, limit)
  );
}

function onlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  path: string,
) {
  if (Object.keys(value).some((key) => !keys.includes(key)))
    invalid(path, `only these fields: ${keys.join(", ")}`);
}

function text(
  value: unknown,
  path: string,
  limit: number,
  allowEmpty = false,
): string {
  if (
    typeof value !== "string" ||
    value.length > limit ||
    (!allowEmpty && !value.trim())
  )
    invalid(
      path,
      `${allowEmpty ? "text" : "non-empty text"} of at most ${limit} characters`,
    );
  return value;
}

/** Validate the browser's projected tool result again at the server boundary. */
export function parseCatalogResult(
  value: unknown,
  storefrontOrigin: string,
): CatalogResult {
  const store = origin(storefrontOrigin);
  if (!object(value)) invalid("$", "a catalog result object");
  onlyKeys(value, ["products", "messages", "queries"], "$");
  const limit = value.queries === undefined ? 10 : MAX_CATALOG_CANDIDATES;
  if (!Array.isArray(value.products) || value.products.length > limit)
    invalid("products", `an array of at most ${limit} products`);
  if (!Array.isArray(value.messages) || value.messages.length > limit)
    invalid("messages", `an array of at most ${limit} messages`);
  const seen = new Set<string>();
  const products = value.products.map((product, index): CatalogProduct => {
    const path = `products[${index}]`;
    if (!object(product)) invalid(path, "a product object");
    onlyKeys(
      product,
      [
        "id", "title", "description", "url", "imageUrl", "priceLabel", "collectionTitles",
      ],
      path,
    );
    const id = text(product.id, `${path}.id`, 100);
    if (!productId.test(id)) invalid(`${path}.id`, "a Shopify Product GID");
    if (seen.has(id)) invalid(`${path}.id`, "a unique Shopify Product GID");
    seen.add(id);
    const url = productUrl(product.url, store);
    if (!url || url !== product.url)
      invalid(
        `${path}.url`,
        "a canonical current-storefront /products/<handle> URL",
      );
    const image =
      product.imageUrl === undefined
        ? undefined
        : catalogImageUrl(product.imageUrl, store);
    if (
      product.imageUrl !== undefined &&
      (!image || image !== product.imageUrl)
    )
      invalid(
        `${path}.imageUrl`,
        "a canonical HTTPS image URL on the storefront or cdn.shopify.com",
      );
    let collections: string[] | undefined;
    if (product.collectionTitles !== undefined) {
      if (
        !Array.isArray(product.collectionTitles) ||
        product.collectionTitles.length > 10
      )
        invalid(
          `${path}.collectionTitles`,
          "an array of at most 10 collection labels",
        );
      collections = product.collectionTitles.map((title, index) =>
        text(title, `${path}.collectionTitles[${index}]`, 100),
      );
      if (new Set(collections).size !== collections.length)
        invalid(`${path}.collectionTitles`, "unique collection labels");
    }
    return {
      id,
      title: text(product.title, `${path}.title`, 200),
      description: text(product.description, `${path}.description`, 2000, true),
      url,
      ...(image ? { imageUrl: image } : {}),
      ...(product.priceLabel !== undefined
        ? { priceLabel: text(product.priceLabel, `${path}.priceLabel`, 100) }
        : {}),
      ...(collections ? { collectionTitles: collections } : {}),
    };
  });
  const messages = value.messages.map((message, index): CatalogMessage => {
    const path = `messages[${index}]`;
    if (!object(message)) invalid(path, "a message object");
    onlyKeys(message, ["type", "code", "text"], path);
    if (message.type !== "info" && message.type !== "warning")
      invalid(`${path}.type`, '"info" or "warning"');
    if (
      message.code !== undefined &&
      (typeof message.code !== "string" || !codePattern.test(message.code))
    )
      invalid(
        `${path}.code`,
        "1-80 letters, numbers, dots, underscores or hyphens",
      );
    return {
      type: message.type,
      text: text(message.text, `${path}.text`, 300),
      ...(typeof message.code === "string" ? { code: message.code } : {}),
    };
  });
  const queries =
    value.queries === undefined
      ? undefined
      : parseCatalogQueryOutcomes(
          value.queries,
          products.map(({ id }) => id),
        );
  const result = { products, messages, ...(queries ? { queries } : {}) };
  if (
    new TextEncoder().encode(JSON.stringify(result)).byteLength >
    MAX_CATALOG_RESULT_BYTES
  )
    invalid("$", "a catalog result of at most 120 KiB");
  return result;
}

/** Validate only durable IDs and query provenance, without retaining catalog descriptions. */
export function parseCatalogQueryOutcomes(
  value: unknown,
  productIds: readonly string[],
): CatalogQueryOutcome[] {
  const seen = new Set(productIds);
  if (!Array.isArray(value) || value.length < 1 || value.length > 3)
    invalid("queries", "an array of 1–3 query outcomes");
  const queryTexts = new Set<string>();
  const covered = new Set<string>();
  const queries = value.map((outcome, index): CatalogQueryOutcome => {
    const path = `queries[${index}]`;
    if (!object(outcome)) invalid(path, "a query outcome");
    onlyKeys(outcome, ["query", "status", "productIds", "error", "retryAfterSeconds"], path);
    const query = text(outcome.query, `${path}.query`, 500);
    if (query !== query.trim() || queryTexts.has(query))
      invalid(`${path}.query`, "a unique trimmed query");
    queryTexts.add(query);
    if (outcome.status !== "succeeded" && outcome.status !== "failed")
      invalid(`${path}.status`, '"succeeded" or "failed"');
    if (!Array.isArray(outcome.productIds) || outcome.productIds.length > 10)
      invalid(`${path}.productIds`, "an array of at most 10 product IDs");
    const ids = outcome.productIds;
    if (
      ids.some((id) => typeof id !== "string" || !seen.has(id)) ||
      new Set(ids).size !== ids.length
    )
      invalid(`${path}.productIds`, "unique IDs present in products");
    if (outcome.status === "failed") {
      if (
        ids.length ||
        !isCatalogQueryError(outcome.error)
      )
        invalid(
          path,
          "a failed outcome with no products and a supported error code",
        );
    } else {
      if (outcome.error !== undefined)
        invalid(`${path}.error`, "no error for a successful query");
      ids.forEach((id) => covered.add(id));
    }
    const retryAfterSeconds = outcome.retryAfterSeconds;
    if (retryAfterSeconds !== undefined &&
        (outcome.error !== "rate_limited" || !isCatalogRetryAfterSeconds(retryAfterSeconds)))
      invalid(`${path}.retryAfterSeconds`, "a nonnegative whole-second delay for a rate-limited query");
    return {
      query,
      status: outcome.status,
      productIds: [...ids],
      ...(outcome.error === undefined
        ? {}
        : { error: outcome.error as CatalogQueryOutcome["error"] }),
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    };
  });
  if (productIds.some((id) => !covered.has(id)))
    invalid("products", "products returned by at least one successful query");
  return queries;
}

/** Bind a browser search result to the exact ordered request at the server boundary. */
export function assertCatalogQueryProvenance(
  result: Pick<CatalogResult, "queries">,
  queries: readonly string[],
): void {
  if (
    !result.queries ||
    result.queries.length !== queries.length ||
    result.queries.some((outcome, index) => outcome.query !== queries[index])
  )
    invalid("queries", "outcomes for the exact ordered requested queries");
}
