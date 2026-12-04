import { Buffer } from "node:buffer";
import { env as processEnv } from "node:process";
import { ManagedIdentityCredential } from "@azure/identity";
import { BlobServiceClient } from "@azure/storage-blob";

export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const JPEG = "image/jpeg";
const KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.jpg$/;
const retryOptions = { maxTries: 3, tryTimeoutInMs: 8_000, retryDelayInMs: 250, maxRetryDelayInMs: 1_000 };
const timeout = () => AbortSignal.timeout(20_000);
let cached;

export function isMediaKey(key) {
  return typeof key === "string" && KEY.test(key);
}

export function blobStorageConfigured(env = processEnv) {
  return Boolean(env.ROMAN_BLOB_CONNECTION_STRING?.trim() || env.ROMAN_BLOB_SERVICE_URL?.trim());
}

export function getMediaContainer(env = processEnv) {
  const connection = env.ROMAN_BLOB_CONNECTION_STRING?.trim();
  const service = env.ROMAN_BLOB_SERVICE_URL?.trim();
  const clientId = env.AZURE_CLIENT_ID?.trim();
  const name = env.ROMAN_BLOB_CONTAINER?.trim() || "roman-media";
  if (Boolean(connection) === Boolean(service)) {
    throw new Error("Configure exactly one of ROMAN_BLOB_SERVICE_URL and ROMAN_BLOB_CONNECTION_STRING.");
  }
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name) || name.includes("--")) {
    throw new Error("ROMAN_BLOB_CONTAINER is not a valid container name.");
  }
  if (cached?.connection === connection && cached?.service === service && cached?.clientId === clientId && cached?.name === name) {
    return cached.container;
  }
  const options = { retryOptions };
  let client;
  if (connection) {
    client = BlobServiceClient.fromConnectionString(connection, options);
  } else {
    const url = URL.parse(service);
    if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error("ROMAN_BLOB_SERVICE_URL must be an HTTPS account endpoint without a path, query or credentials.");
    }
    const identity = clientId ? new ManagedIdentityCredential({ clientId }) : new ManagedIdentityCredential();
    client = new BlobServiceClient(url.origin, identity, options);
  }
  const container = client.getContainerClient(name);
  cached = { connection, service, clientId, name, container };
  return container;
}

export async function ensurePrivateMediaContainer({ initialize = false, env = processEnv, abortSignal = timeout() } = {}) {
  const container = getMediaContainer(env);
  if (initialize) await container.createIfNotExists({ abortSignal });
  const properties = await container.getProperties({ abortSignal });
  if (properties.publicAccess) throw new Error("Roman's image container must not allow anonymous access.");
  return container;
}

/** @param {import('@azure/storage-blob').BlockBlobClient} blob @param {Buffer} bytes @param {Date} [deadline] */
export async function uploadMediaBlob(blob, bytes, deadline) {
  if (!bytes.length || bytes.length > MAX_MEDIA_BYTES) throw new Error("Invalid private image size.");
  const remaining = deadline ? Math.min(20_000, deadline.getTime() - Date.now()) : 20_000;
  if (remaining <= 0) throw new Error("The private image write deadline expired.");
  await blob.upload(bytes, bytes.length, {
    abortSignal: AbortSignal.timeout(remaining),
    conditions: { ifNoneMatch: "*" },
    blobHTTPHeaders: { blobContentType: JPEG },
  });
}

/** @param {import('@azure/storage-blob').BlobClient} blob @param {AbortSignal} [signal] */
export async function downloadMediaBlob(blob, signal) {
  const abortSignal = signal ? AbortSignal.any([signal, timeout()]) : timeout();
  const { contentLength, contentType, readableStreamBody: stream } = await blob.download(0, undefined, { abortSignal });
  if (!stream || !contentLength || contentLength > MAX_MEDIA_BYTES || contentType !== JPEG) {
    if (stream && "destroy" in stream) stream.destroy();
    throw new Error("Invalid private image size or content type.");
  }
  const bytes = Buffer.alloc(contentLength);
  let length = 0;
  const abort = () => { if ("destroy" in stream) stream.destroy(); };
  abortSignal.addEventListener("abort", abort, { once: true });
  try {
    abortSignal.throwIfAborted();
    for await (const chunk of stream) {
      if (length + chunk.length > contentLength) throw new Error("Invalid private image length.");
      bytes.set(chunk, length);
      length += chunk.length;
    }
    abortSignal.throwIfAborted();
    if (length !== contentLength) throw new Error("Invalid private image length.");
    return bytes;
  } finally {
    abortSignal.removeEventListener("abort", abort);
    abort();
  }
}
