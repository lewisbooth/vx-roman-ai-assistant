import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { STOREFRONT_GRAPHQL_PATH } from "../shared/catalog";
import { GUIDE_LIBRARY_PATHS } from "../shared/guide-library";
import { parseProductPath } from "../shared/product-path";
import { isConversationStorefront } from "../shared/storefronts";
import {
  PublicHttpsResponseError,
  readPublicHttpsBody,
  raceAbort,
} from "./public-https.server";

const maxCacheBytes = 16 * 1024 * 1024;
const maxInFlight = 8;
const maxInFlightPerOrigin = 4;
const maxPageBytes = 2 * 1024 * 1024;
const cacheMs = 60_000;
type Entry = { expiresAt: number } & (
  | { bytes: Buffer }
  | { error: PublicHttpsResponseError }
);
const cache = new Map<string, Entry>();
const pending = new Map<string, { origin: string; read: Promise<Buffer> }>();
let cacheBytes = 0;

function drop(key: string, entry: Entry) {
  if (cache.delete(key) && "bytes" in entry) cacheBytes -= entry.bytes.length;
}

function remember(key: string, entry: Entry) {
  const size = "bytes" in entry ? entry.bytes.length : 0;
  for (const [oldKey, cached] of cache) {
    if (cache.size < 128 && cacheBytes + size <= maxCacheBytes) break;
    drop(oldKey, cached);
  }
  cache.set(key, entry);
  cacheBytes += size;
}

function queryData(bytes: Buffer): unknown {
  const response = JSON.parse(bytes.toString("utf8"));
  if (!response?.data || response.errors !== undefined)
    throw new Error("The Storefront API could not verify the source.");
  return response.data;
}

async function readCatalog(
  url: URL,
  contentType: string,
  signal?: AbortSignal,
  json?: string,
) {
  signal?.throwIfAborted();
  const key = json === undefined ? url.href : url.href + "\n" + json;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now) {
    if ("error" in hit) throw hit.error;
    return hit.bytes;
  }
  if (hit) drop(key, hit);
  let load = pending.get(key);
  if (!load) {
    if (
      pending.size >= maxInFlight ||
      [...pending.values()].filter((item) => item.origin === url.origin)
        .length >= maxInFlightPerOrigin
    )
      throw new Error("Public catalog verification is busy.");
    const read = readPublicHttpsBody(url, {
      signal: AbortSignal.timeout(5_000),
      contentType,
      byteLimit: maxPageBytes,
      json,
    })
      .then((bytes) => {
        // A GraphQL error may arrive with HTTP 200. Keep it out of the cache.
        if (json !== undefined) queryData(bytes);
        remember(key, { bytes, expiresAt: Date.now() + cacheMs });
        return bytes;
      })
      .catch((error: unknown) => {
        if (error instanceof PublicHttpsResponseError && error.status === 403)
          remember(key, { error, expiresAt: Date.now() + 10_000 });
        throw error;
      })
      .finally(() => pending.delete(key));
    load = { origin: url.origin, read };
    pending.set(key, load);
  }
  return signal ? raceAbort(load.read, signal) : load.read;
}

type PageInput = {
  origin: string;
  path: string;
  signal?: AbortSignal;
  variantId?: string;
};

export async function readCatalogPage({
  origin,
  path,
  signal,
  variantId,
}: PageInput) {
  if (!isConversationStorefront(origin))
    throw new Error("Public catalog origin is not configured.");
  const library = Object.values(GUIDE_LIBRARY_PATHS).some(
    (value) => value === path,
  );
  const url = new URL(library ? path : parseProductPath(path), origin);
  if (variantId !== undefined) {
    if (library || !/^[1-9]\d{0,19}$/.test(variantId))
      throw new Error("Invalid catalog variant.");
    url.searchParams.set("variant", variantId);
  }
  const body = await readCatalog(url, "text/html", signal);
  return { document: parse(body.toString("utf8")), url };
}

export async function readCatalogProduct({
  origin,
  path,
  signal,
}: Omit<PageInput, "variantId">): Promise<unknown> {
  if (!isConversationStorefront(origin))
    throw new Error("Public catalog origin is not configured.");
  const url = new URL(parseProductPath(path) + ".js", origin);
  const body = await readCatalog(url, "application/json", signal);
  return JSON.parse(body.toString("utf8"));
}

/** Reads a fixed Shopify Storefront operation on the authenticated shop's origin. */
export async function readStorefrontQuery(
  origin: string,
  query: string,
  variables: Record<string, string>,
  signal: AbortSignal,
): Promise<unknown> {
  if (!isConversationStorefront(origin))
    throw new Error("Storefront API origin is not configured.");
  const url = new URL(STOREFRONT_GRAPHQL_PATH, origin);
  const body = await readCatalog(
    url,
    "application/json",
    signal,
    JSON.stringify({ query, variables }),
  );
  return queryData(body);
}

export type CatalogElement = DefaultTreeAdapterTypes.Element;

export function* catalogElements(
  node: DefaultTreeAdapterTypes.Node,
): IterableIterator<CatalogElement> {
  const queue = [node];
  while (queue.length) {
    const current = queue.pop()!;
    if ("tagName" in current) yield current;
    if ("childNodes" in current)
      for (let i = current.childNodes.length - 1; i >= 0; i--)
        queue.push(current.childNodes[i]);
  }
}

export function catalogAttribute(element: CatalogElement, name: string) {
  return element.attrs.find((attribute) => attribute.name === name)?.value;
}

export function catalogAncestor(
  element: CatalogElement,
  predicate: (node: CatalogElement) => boolean,
) {
  for (
    let parent = element.parentNode;
    parent && "tagName" in parent;
    parent = parent.parentNode
  )
    if (predicate(parent)) return parent;
}
