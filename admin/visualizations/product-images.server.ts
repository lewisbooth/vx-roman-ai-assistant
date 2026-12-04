import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ImageValidationError, MAXIMUM_PHOTO_BYTES, normalizeProductImage } from "./image.server";
import type { NormalizedImage } from "./image.server";
import type { ProductImageRole } from "../../shared/visualizations";
import { isShopifyProductAssetPath } from "../../shared/product-reference-rules";
import { isPublicAddress, raceAbort, requestPinnedHttps } from "../public-https.server";
export { isPublicAddress as isPublicImageAddress } from "../public-https.server";

export interface ProductReference {
  url: string;
  role: ProductImageRole;
}

export interface PreparedProductReference extends ProductReference {
  image: NormalizedImage;
}

export class ProductImageError extends Error {
  constructor(
    readonly code: string = "invalid_reference",
    message = "The product images could not be prepared securely.",
  ) {
    super(message);
    this.name = "ProductImageError";
  }
}

export function validateProductImageUrl(
  raw: string,
  allowedOrigins: readonly string[],
) {
  if (!raw || raw.length > 4096 || /\s|\p{Cc}/u.test(raw))
    throw new ProductImageError();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProductImageError();
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hash ||
    (url.port && url.port !== "443") ||
    !allowedOrigins.includes(url.origin)
  )
    throw new ProductImageError();
  if (!isShopifyProductAssetPath(url)) throw new ProductImageError();
  return url;
}

type Address = { address: string; family: number };
type ReferenceOptions = {
  allowedOrigins: readonly string[];
  signal?: AbortSignal;
  // Narrow test seam; production always uses the DNS-pinned HTTPS implementation.
  resolve?: (hostname: string) => Promise<Address[]>;
  download?: (
    url: URL,
    addresses: readonly Address[],
    signal: AbortSignal,
  ) => Promise<{ bytes: Buffer; contentType: string }>;
};

export async function fetchProductReferences(
  references: readonly ProductReference[],
  options: ReferenceOptions,
): Promise<PreparedProductReference[]> {
  if (
    references.length < 1 ||
    references.length > 4 ||
    new Set(references.map((reference) => reference.url)).size !==
      references.length ||
    references.some(
      (reference) =>
        !["installation", "detail", "unknown"].includes(reference.role),
    )
  )
    throw new ProductImageError("invalid_reference", "Supply one to four distinct product images.");
  // Check the whole batch before DNS or download; trusted receipt validation is
  // still required by the job owner before these URLs reach this boundary.
  const urls = references.map((reference) =>
    validateProductImageUrl(reference.url, options.allowedOrigins),
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000);
  const result: PreparedProductReference[] = [];
  let stage: "dns_lookup" | "download" | "normalize" = "dns_lookup";
  try {
    for (let index = 0; index < references.length; index++) {
      signal.throwIfAborted();
      const url = urls[index];
      stage = "dns_lookup";
      const addresses = await raceAbort(
        (
          options.resolve ??
          ((hostname) => lookup(hostname, { all: true, verbatim: true }))
        )(url.hostname),
        signal,
      );
      if (
        addresses.length < 1 ||
        addresses.length > 16 ||
        addresses.some(
          (address) =>
            !isPublicAddress(address.address) ||
            isIP(address.address) !== address.family,
        )
      )
        throw new ProductImageError("dns_address_rejected");
      stage = "download";
      const download = options.download ?? downloadPinnedImage;
      let source;
      try {
        source = await download(url, addresses, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!isInterruptedDownload(error)) throw error;
        // Only replay this public GET, pinned to the next verified address when available.
        const pinned = addresses.length > 1 ? addresses.slice(1) : addresses;
        source = await download(url, pinned, signal);
      }
      stage = "normalize";
      const image = await normalizeProductImage(source.bytes, {
        contentType: source.contentType,
        signal,
      });
      result.push({ ...references[index], image });
    }
    return result;
  } catch (error) {
    options.signal?.throwIfAborted();
    if (signal.aborted)
      throw new ProductImageError("preparation_timeout", "Product image preparation timed out.");
    if (error instanceof ProductImageError) throw error;
    if (error instanceof ImageValidationError) throw new ProductImageError(error.code);
    if (stage === "download" && isInterruptedDownload(error))
      throw new ProductImageError("download_interrupted");
    throw new ProductImageError(stage);
  }
}

function isInterruptedDownload(error: unknown) {
  return error instanceof Error && "code" in error &&
    ["ECONNRESET", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH"].includes(String(error.code));
}

function downloadPinnedImage(
  url: URL,
  addresses: readonly Address[],
  signal: AbortSignal,
): Promise<{ bytes: Buffer; contentType: string }> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const req = requestPinnedHttps(
      url,
      addresses[0],
      signal,
      { Accept: "image/jpeg, image/png, image/webp" },
      (response) => {
        void (async () => {
          const type = response.headers["content-type"]
            ?.toLowerCase()
            .split(";")[0]
            .trim();
          const declared = response.headers["content-length"];
          const encoding = response.headers["content-encoding"];
          if (response.statusCode !== 200)
            throw new ProductImageError(`http_${response.statusCode ?? "missing"}`);
          if (
            !type ||
            !["image/jpeg", "image/png", "image/webp"].includes(type) ||
            !declared ||
            !/^[1-9]\d*$/.test(declared) ||
            Number(declared) > MAXIMUM_PHOTO_BYTES ||
            (encoding && encoding.toLowerCase() !== "identity")
          )
            throw new ProductImageError("invalid_response_headers");
          const chunks: Buffer[] = [];
          let length = 0;
          for await (const chunk of response) {
            signal.throwIfAborted();
            length += chunk.length;
            if (length > MAXIMUM_PHOTO_BYTES || length > Number(declared))
              throw new ProductImageError("invalid_response_length");
            chunks.push(chunk);
          }
          if (length !== Number(declared)) throw new ProductImageError("invalid_response_length");
          resolve({ bytes: Buffer.concat(chunks, length), contentType: type });
        })().catch((error: unknown) => {
          reject(error);
          response.destroy();
          req.destroy();
        });
      },
    );
    req.setTimeout(5_000, () => {
      req.destroy(Object.assign(new Error("Product image download timed out."), { code: "ETIMEDOUT" }));
    });
    req.on("error", reject);
    req.end();
  });
}
