import {
  MAX_NEW_CHATS_PER_WINDOW,
  NEW_CHAT_WINDOW_MS,
} from "../conversations/limits.server";
import prisma from "../db.server";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Count persisted chat starts for this shop in the 24 hours ending at the snapshot. */
export async function getChatVolume(shop: string, now = new Date()) {
  const end = now.getTime();
  const start = end - DAY_MS;
  const counts = Array<number>(DAY_MS / NEW_CHAT_WINDOW_MS).fill(0);
  const chats = await prisma.conversation.findMany({
    where: { shop, createdAt: { gte: new Date(start), lt: now } },
    select: { createdAt: true },
  });
  for (const { createdAt } of chats) {
    const index = Math.floor((createdAt.getTime() - start) / NEW_CHAT_WINDOW_MS);
    counts[index]++;
  }
  return {
    limit: MAX_NEW_CHATS_PER_WINDOW,
    windowMs: NEW_CHAT_WINDOW_MS,
    start,
    counts,
  };
}

export type ChatVolumeReport = Awaited<ReturnType<typeof getChatVolume>>;
