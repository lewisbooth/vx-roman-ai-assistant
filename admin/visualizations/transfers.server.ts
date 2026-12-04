import { ConversationError, GalleryUploadBusyError } from "../conversations/errors.server";
import type { GalleryIdentity } from "./auth.server";
import { MAX_MEDIA_BYTES } from "./blob-client.server.mjs";

const MIB = 1024 * 1024;
export const MAX_UPLOAD_BODY_BYTES = 26 * MIB;
const MAX_ACTIVE_UPLOADS = 10;
const WINDOW_MS = 60_000;
const MAX_TRACKED_OWNERS = 4096;

type Totals = { active: number; requests: number; bytes: number };
const limits = {
  upload: {
    reserveBytes: MAX_UPLOAD_BODY_BYTES,
    process: { active: MAX_ACTIVE_UPLOADS, requests: 96, bytes: 96 * MAX_UPLOAD_BODY_BYTES },
    shop: { active: MAX_ACTIVE_UPLOADS, requests: 64, bytes: 64 * MAX_UPLOAD_BODY_BYTES },
    owner: { active: 1, requests: 6, bytes: 6 * MAX_UPLOAD_BODY_BYTES },
  },
  download: {
    reserveBytes: MAX_MEDIA_BYTES,
    process: { active: 16, requests: 1600, bytes: 2048 * MIB },
    shop: { active: 12, requests: 1000, bytes: 1024 * MIB },
    owner: { active: 6, requests: 120, bytes: 128 * MIB },
  },
} as const;
type Kind = keyof typeof limits;

function totals(): Totals {
  return { active: 0, requests: 0, bytes: 0 };
}

function counters() {
  return { process: totals(), owners: new Map<string, Totals>(), shops: new Map<string, Totals>() };
}

const transfers = { upload: counters(), download: counters() };
let windowStarted = -1;

function startWindow(window: number) {
  if (window <= windowStarted) return;
  windowStarted = window;
  for (const state of Object.values(transfers)) {
    state.process.requests = state.process.bytes = 0;
    for (const entries of [state.owners, state.shops]) {
      for (const [key, count] of entries) {
        if (!count.active) entries.delete(key);
        else count.requests = count.bytes = 0;
      }
    }
  }
}

function wouldExceedAllowance(count: Totals, limit: Totals, bytes: number) {
  return count.requests >= limit.requests || count.bytes + bytes > limit.bytes;
}

/** Reserve worst-case bytes before storage I/O. Failed attempts charge their
 * allowance, and a complete read refunds only unused reserved bytes. */
export function beginGalleryTransfer(owner: GalleryIdentity, kind: Kind) {
  startWindow(Math.floor(Date.now() / WINDOW_MS));
  const state = transfers[kind];
  const limit = limits[kind];
  const ownerCount = state.owners.get(owner.id) ?? totals();
  const shopCount = state.shops.get(owner.shop) ?? totals();
  const charged = [ownerCount, shopCount, state.process];
  if (
    (!state.owners.has(owner.id) && state.owners.size >= MAX_TRACKED_OWNERS) ||
    wouldExceedAllowance(ownerCount, limit.owner, limit.reserveBytes) ||
    wouldExceedAllowance(shopCount, limit.shop, limit.reserveBytes) ||
    wouldExceedAllowance(state.process, limit.process, limit.reserveBytes)
  ) throw new ConversationError(429, "The gallery is busy. Please try again in a moment.");
  if (ownerCount.active >= limit.owner.active || shopCount.active >= limit.shop.active || state.process.active >= limit.process.active) {
    // This branch runs before upload intake. The client can offer a safe retry.
    if (kind === "upload") throw new GalleryUploadBusyError();
    throw new ConversationError(429, "The gallery is busy. Please try again in a moment.");
  }

  state.owners.set(owner.id, ownerCount);
  state.shops.set(owner.shop, shopCount);
  for (const count of charged) {
    count.active++;
    count.requests++;
    count.bytes += limit.reserveBytes;
  }

  const admittedWindow = windowStarted;
  let released = false;
  let actualBytes = limit.reserveBytes;
  return {
    recordBytes(bytes: number) {
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > limit.reserveBytes)
        throw new Error("Invalid Gallery transfer size.");
      actualBytes = bytes;
    },
    release() {
      if (released) return;
      released = true;
      for (const count of charged) {
        count.active--;
        if (admittedWindow === windowStarted) count.bytes -= limit.reserveBytes - actualBytes;
      }
    },
  };
}

/** Hold the permit through HTTP backpressure without copying the full image.
 * The caller creates the stream only after the final authorization check. */
export function galleryImageBody(bytes: Uint8Array, signal: AbortSignal, release: () => void) {
  let offset = 0;
  const chunkBytes = 64 * 1024;
  let abort: () => void;
  function finish() {
    signal.removeEventListener("abort", abort);
    release();
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      abort = () => { controller.error(signal.reason); finish(); };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    },
    pull(controller) {
      if (offset === bytes.length) {
        controller.close();
        finish();
        return;
      }
      const end = Math.min(offset + chunkBytes, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
    cancel: finish,
  }, { highWaterMark: 0 });
}
