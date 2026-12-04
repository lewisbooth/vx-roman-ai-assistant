import { lookup } from "node:dns/promises";
import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { request } from "node:https";
import { isIP, type LookupFunction } from "node:net";

const excludedV4 = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const;

const ipv4Number = (value: string) =>
  value.split(".").reduce((total, part) => total * 256 + Number(part), 0);

function ipv6Number(value: string): bigint | null {
  if (value.includes("%") || value.includes(".")) return null;
  const halves = value.toLowerCase().split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  const groups =
    halves.length === 2
      ? [...left, ...Array(missing).fill("0"), ...right]
      : left;
  if (groups.length !== 8) return null;
  return groups.reduce(
    (total, group) => (total << 16n) | BigInt(`0x${group}`),
    0n,
  );
}

const inV6Range = (value: bigint, base: string, prefix: number) =>
  value >> BigInt(128 - prefix) === ipv6Number(base)! >> BigInt(128 - prefix);

// Conservative globally reachable unicast subset. Reject an entire DNS answer
// when any address is private or special-use, then pin the HTTPS socket.
export function isPublicAddress(address: string) {
  if (isIP(address) === 4) {
    const value = ipv4Number(address);
    return !excludedV4.some(
      ([base, prefix]) =>
        Math.floor(value / 2 ** (32 - prefix)) ===
        Math.floor(ipv4Number(base) / 2 ** (32 - prefix)),
    );
  }
  if (isIP(address) !== 6) return false;
  const value = ipv6Number(address);
  if (value === null || !inV6Range(value, "2000::", 3)) return false;
  return ![
    ["2001::", 23],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["3fff::", 20],
  ].some(([base, prefix]) => inV6Range(value, String(base), Number(prefix)));
}

export function raceAbort<T>(
  pending: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    // The producer can still reject after the caller has stopped waiting.
    void pending.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    void pending
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", stop));
  });
}

export function requestPinnedHttps(
  url: URL,
  address: { address: string; family: number },
  signal: AbortSignal,
  headers: OutgoingHttpHeaders,
  onResponse: (response: IncomingMessage) => void,
  method: "GET" | "POST" = "GET",
) {
  const pinnedLookup: LookupFunction = (_host, _options, done) =>
    done(null, address.address, address.family);
  return request(
    url,
    {
      method,
      agent: false,
      lookup: pinnedLookup,
      family: address.family,
      servername: url.hostname,
      rejectUnauthorized: true,
      signal,
      maxHeaderSize: 16 * 1024,
      headers: { ...headers, "Accept-Encoding": "identity" },
    },
    onResponse,
  );
}

export class PublicHttpsResponseError extends Error {
  constructor(readonly status: number) {
    super("Unexpected public HTTPS status.");
  }
}

export async function readPublicHttpsBody(
  url: URL,
  {
    signal,
    contentType,
    byteLimit,
    json,
  }: {
    signal: AbortSignal;
    contentType: string;
    byteLimit: number;
    json?: string;
  },
): Promise<Buffer> {
  signal.throwIfAborted();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash
  )
    throw new Error("Invalid public HTTPS URL.");

  const addresses = await raceAbort(
    lookup(url.hostname, { all: true, order: "ipv4first" }),
    signal,
  );
  signal.throwIfAborted();
  if (
    !addresses.length ||
    addresses.length > 16 ||
    addresses.some(
      ({ address, family }) =>
        !isPublicAddress(address) || isIP(address) !== family,
    )
  )
    throw new Error("Public HTTPS address unavailable.");

  return new Promise((resolve, reject) => {
    const headers: OutgoingHttpHeaders = { Accept: contentType };
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(json);
    }
    const req = requestPinnedHttps(
      url,
      addresses[0],
      signal,
      headers,
      (response) => {
        void (async () => {
          if (response.statusCode !== 200)
            throw new PublicHttpsResponseError(response.statusCode ?? 0);
          const type = response.headers["content-type"]
            ?.split(";", 1)[0]
            ?.trim()
            .toLowerCase();
          const encoding = response.headers["content-encoding"];
          const declared = response.headers["content-length"];
          if (
            type !== contentType ||
            (encoding && encoding.toLowerCase() !== "identity") ||
            (declared !== undefined &&
              (!/^\d+$/.test(declared) || Number(declared) > byteLimit))
          )
            throw new Error("Unexpected public HTTPS response.");
          const chunks: Buffer[] = [];
          let size = 0;
          for await (const chunk of response) {
            signal.throwIfAborted();
            size += chunk.length;
            if (size > byteLimit)
              throw new Error("Public HTTPS response exceeded its byte limit.");
            chunks.push(chunk);
          }
          if (declared !== undefined && size !== Number(declared))
            throw new Error("Incomplete public HTTPS response.");
          resolve(Buffer.concat(chunks, size));
        })().catch((error: unknown) => {
          reject(error);
          response.destroy();
          req.destroy();
        });
      },
      json === undefined ? "GET" : "POST",
    );
    req.on("error", reject);
    req.end(json);
  });
}
