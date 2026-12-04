const MAX_BODY_BYTES = 64 * 1024;
const BODY_DEADLINE_MS = 2_000;
const MAX_IN_FLIGHT = 16;
let inFlight = 0;

function rejected(status: number) {
  // The body may still be arriving. Close after the rejection has been sent.
  return new Response(null, { status, headers: { Connection: "close" } });
}

async function readBoundedBody(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  const declared = request.headers.get("Content-Length");
  if (declared !== null && !/^\d+$/.test(declared)) throw rejected(400);
  const size = declared === null ? MAX_BODY_BYTES : Number(declared);
  if (size > MAX_BODY_BYTES) throw rejected(413);
  if (!request.body) throw rejected(400);

  const reader = request.body.getReader();
  const bytes = new Uint8Array(size);
  const deadline = AbortSignal.timeout(BODY_DEADLINE_MS);
  const signal = AbortSignal.any([request.signal, deadline]);
  let rejectAbort: (response: Response) => void = () => undefined;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const abort = () => rejectAbort(rejected(deadline.aborted ? 408 : 400));
  signal.addEventListener("abort", abort, { once: true });

  async function read() {
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (length + value.length > size) throw rejected(413);
      bytes.set(value, length);
      length += value.length;
    }
    if (declared !== null && length !== size) throw rejected(400);
    return bytes.subarray(0, length);
  }

  try {
    if (signal.aborted) throw rejected(400);
    return await Promise.race([read(), aborted]);
  } catch (error) {
    throw error instanceof Response ? error : rejected(400);
  } finally {
    signal.removeEventListener("abort", abort);
    // Canceling the Express adapter's reader destroys the socket immediately.
    // Releasing the reader and sending Connection: close delivers the status.
    reader.releaseLock();
  }
}

/** Bound intake before validation, retaining the exact bytes and headers for Shopify's verifier. */
export async function withBoundedWebhookBody<T>(
  request: Request,
  verify: (bounded: Request) => Promise<T>,
): Promise<T> {
  if (request.method !== "POST") throw new Response(null, { status: 405, headers: { Allow: "POST" } });
  if (inFlight >= MAX_IN_FLIGHT) throw rejected(503);
  inFlight += 1;
  try {
    const bytes = await readBoundedBody(request);
    return await verify(new Request(request.url, {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
      body: bytes,
    }));
  } finally {
    inFlight -= 1;
  }
}
