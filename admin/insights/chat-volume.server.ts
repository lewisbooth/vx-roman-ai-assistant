import prisma from "../db.server";

const HOUR_MS = 60 * 60 * 1000;

/** Count persisted chat starts for this shop in the 24 hours ending at the snapshot. */
export async function getChatVolume(shop: string, now = new Date()) {
  const start = new Date(now.getTime() - 24 * HOUR_MS);
  const counts = Array<number>(24).fill(0);
  const hours = await prisma.$queryRaw<{ bucket: bigint; total: bigint }[]>`
    WITH chatStarts AS (
      SELECT DATEDIFF_BIG(millisecond, ${start}, [createdAt]) / ${HOUR_MS} AS bucket
      FROM [Conversation]
      WHERE [shop] = ${shop} AND [createdAt] >= ${start} AND [createdAt] < ${now}
    )
    SELECT bucket, COUNT_BIG(*) AS total FROM chatStarts GROUP BY bucket`;
  for (const { bucket, total } of hours) {
    counts[Number(bucket)] = Number(total);
  }
  return {
    windowMs: HOUR_MS,
    start: start.getTime(),
    counts,
  };
}

export type ChatVolumeReport = Awaited<ReturnType<typeof getChatVolume>>;
