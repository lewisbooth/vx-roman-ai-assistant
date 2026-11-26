import {
  isCatalogRetryAfterSeconds,
  type CatalogQueryError,
} from "../../../shared/catalog";

export interface StorefrontCatalogContext {
  country?: string;
  language?: string;
}

const endpoint = "/api/2026-07/graphql.json";
const maxResponseBytes = 1024 * 1024;

const productFields = `
fragment RomanCatalogProduct on Product {
  id
  handle
  title
  description(truncateAt: 2000)
  onlineStoreUrl
  featuredImage { url }
  selectedOrFirstAvailableVariant { image { url } }
  priceRange { minVariantPrice { amount currencyCode } }
  collections(first: 10) { nodes { title } }
}
`;

const nodeFields = `
fragment RomanCatalogNode on Node {
  __typename
  id
  ...RomanCatalogProduct
  ... on ProductVariant {
    image { url }
    product { ...RomanCatalogProduct }
  }
}
${productFields}`;

export const searchProductsQuery = `
query RomanSearchProducts($query: String!, $country: CountryCode, $language: LanguageCode)
  @inContext(country: $country, language: $language) {
  search(first: 10, query: $query, types: [PRODUCT]) {
    nodes { ...RomanCatalogProduct }
  }
}
${productFields}`;

export const getProductQuery = `
query RomanGetProduct($id: ID!, $country: CountryCode, $language: LanguageCode)
  @inContext(country: $country, language: $language) {
  node(id: $id) { ...RomanCatalogNode }
}
${nodeFields}`;

export const lookupCatalogQuery = `
query RomanLookupCatalog($ids: [ID!]!, $country: CountryCode, $language: LanguageCode)
  @inContext(country: $country, language: $language) {
  nodes(ids: $ids) { ...RomanCatalogNode }
}
${nodeFields}`;

export class CatalogRequestError extends Error {
  constructor(
    readonly code: CatalogQueryError,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

function retryAfterSeconds(response: Response): number | undefined {
  const value = response.headers.get("Retry-After")?.trim();
  if (!value) return;
  if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) {
    const [whole, fraction = ""] = value.split(".");
    const seconds = Number(whole) + (/[1-9]/.test(fraction) ? 1 : 0);
    return isCatalogRetryAfterSeconds(seconds) ? seconds : undefined;
  }
  // Normalize both obsolete HTTP-date forms, then round-trip to reject rolled dates.
  const now = Date.now();
  let utc = value;
  const rfc850 =
    /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(
      value,
    );
  const asctime =
    /^([A-Za-z]{3}) ([A-Za-z]{3}) ([ \d]\d) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(
      value,
    );
  if (rfc850) {
    const [, weekday, day, month, shortYear, time] = rfc850;
    const latestYear = new Date(now).getUTCFullYear() + 50;
    const year = latestYear - ((latestYear - Number(shortYear)) % 100);
    utc = `${weekday.slice(0, 3)}, ${day} ${month} ${year} ${time} GMT`;
  } else if (asctime) {
    const [, weekday, month, day, time, year] = asctime;
    utc = `${weekday}, ${day.replace(" ", "0")} ${month} ${year} ${time} GMT`;
  }
  const date = new Date(utc);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === utc)
    return Math.max(0, Math.ceil((date.getTime() - now) / 1000));
}

function httpErrorCode(status: number): CatalogQueryError {
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 429) return "rate_limited";
  if (status >= 500 && status <= 599) return "service_unavailable";
  return "request_failed";
}

function graphQLErrorCode(errors: unknown[]): CatalogQueryError {
  const codes = errors.map((error) => {
    if (isObject(error) && isObject(error.extensions))
      return error.extensions.code;
  });
  if (codes.includes("THROTTLED")) return "rate_limited";
  if (codes.includes("ACCESS_DENIED")) return "unauthorized";
  if (
    codes.includes("INTERNAL_SERVER_ERROR") ||
    codes.includes("SERVICE_UNAVAILABLE")
  )
    return "service_unavailable";
  return "request_failed";
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function invalidCatalogResponse(message: string): CatalogRequestError {
  return new CatalogRequestError("invalid_response", message);
}

async function readEnvelope(
  response: Response,
  signal: AbortSignal,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty response body.");
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    const length = response.headers.get("content-length");
    if (length && (!/^\d+$/.test(length) || Number(length) > maxResponseBytes))
      throw new Error("Response exceeds the size limit.");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let bytes = 0;
    for (;;) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxResponseBytes)
        throw new Error("Response exceeds the size limit.");
      text += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function contextVariables(context: StorefrontCatalogContext | undefined) {
  const country = context?.country?.trim().toUpperCase() ?? "";
  let language =
    context?.language?.trim().toUpperCase().replaceAll("-", "_") ?? "";
  // Shopify has region-specific enum values for Portuguese and Chinese.
  if (!/^(?:PT_BR|PT_PT|ZH_CN|ZH_TW)$/.test(language))
    language = language.split("_")[0];
  return {
    ...(/^[A-Z]{2}$/.test(country) ? { country } : {}),
    ...(/^(?:[A-Z]{2,3}|PT_BR|PT_PT|ZH_CN|ZH_TW)$/.test(language)
      ? { language }
      : {}),
  };
}

export async function requestStorefrontGraphQL(
  query: string,
  variables: Record<string, unknown>,
  signal: AbortSignal,
  context?: StorefrontCatalogContext,
): Promise<Record<string, unknown>> {
  signal.throwIfAborted();
  let response: Response;
  try {
    response = await fetch(new URL(endpoint, window.location.origin), {
      method: "POST",
      mode: "same-origin",
      credentials: "same-origin",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        variables: { ...variables, ...contextVariables(context) },
      }),
      signal,
    });
  } catch {
    signal.throwIfAborted();
    throw new CatalogRequestError(
      "request_failed",
      "Could not reach this storefront's Shopify catalog.",
    );
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    signal.throwIfAborted();
    const code = httpErrorCode(response.status);
    throw new CatalogRequestError(
      code,
      `Shopify catalog request failed (HTTP ${response.status}).`,
      code === "rate_limited" ? retryAfterSeconds(response) : undefined,
    );
  }

  let envelope: unknown;
  try {
    envelope = await readEnvelope(response, signal);
  } catch {
    signal.throwIfAborted();
    throw invalidCatalogResponse(
      "Shopify did not return a valid catalog JSON response.",
    );
  }
  signal.throwIfAborted();
  if (
    !isObject(envelope) ||
    (envelope.errors !== undefined && !Array.isArray(envelope.errors))
  )
    throw invalidCatalogResponse(
      "Shopify returned an invalid catalog response.",
    );
  if (Array.isArray(envelope.errors) && envelope.errors.length) {
    const code = graphQLErrorCode(envelope.errors);
    throw new CatalogRequestError(
      code,
      "Shopify could not complete the catalog request.",
      code === "rate_limited" ? retryAfterSeconds(response) : undefined,
    );
  }
  if (!isObject(envelope.data))
    throw invalidCatalogResponse(
      "Shopify returned a catalog response without data.",
    );
  return envelope.data;
}
