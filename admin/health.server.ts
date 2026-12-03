import prisma from "./db.server";
import { ensurePrivateMediaContainer } from "./visualizations/blob-client.server.mjs";

const DEADLINE_MS = 3_000;
const CACHE_MS = 5_000;
let sample: Promise<boolean> | undefined;
let expiresAt = 0;

export function isReady() {
  if (sample && Date.now() < expiresAt) return sample;

  // Share the check across callers, including while a timed-out SQL call is still settling.
  expiresAt = Infinity;
  sample = new Promise<boolean>((resolve) => {
    const deadline = setTimeout(() => resolve(false), DEADLINE_MS);
    void Promise.allSettled([
      prisma.$queryRaw`SELECT TOP (0) [id] FROM [dbo].[Session]`,
      ensurePrivateMediaContainer({ abortSignal: AbortSignal.timeout(DEADLINE_MS) }),
    ]).then((results) => {
      clearTimeout(deadline);
      expiresAt = Date.now() + CACHE_MS;
      resolve(results.every((result) => result.status === "fulfilled"));
    });
  });
  return sample;
}
