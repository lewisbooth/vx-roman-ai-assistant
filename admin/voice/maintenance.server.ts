import prisma from "../db.server";
import { purgeExpiredVoiceControls } from "./commands.server";
import { expiredVoiceSessionWhere, recoverVoiceSessions } from "./repository.server";

/** Finish abandoned calls even if the shopper and their serving process both leave. */
export async function maintainVoiceSessions() {
  await purgeExpiredVoiceControls();
  const stale = await prisma.voiceSession.findMany({
    where: expiredVoiceSessionWhere(),
    orderBy: { leaseExpiresAt: "asc" },
    select: { conversationId: true },
    take: 50,
  });
  for (const { conversationId } of stale) await recoverVoiceSessions(conversationId);
}

let started = false;
export function startVoiceMaintenance() {
  if (started) return;
  started = true;
  const run = async () => {
    try {
      await maintainVoiceSessions();
    } catch {
      console.error("[Roman] Voice lease and command cleanup failed.");
    } finally {
      setTimeout(run, 30_000).unref();
    }
  };
  void run();
}
