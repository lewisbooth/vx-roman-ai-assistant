import type { Prisma } from "@prisma/client";
import prisma from "../db.server";

/** Keep lifecycle, sequence and browser claims ordered for this chat only. */
export async function lockConversationWrite(transaction: Prisma.TransactionClient, id: string): Promise<void> {
  await transaction.$queryRaw`
    SELECT [id] FROM [dbo].[Conversation] WITH (UPDLOCK, ROWLOCK) WHERE [id] = ${id}
  `;
}

export function withConversationWrite<T>(
  id: string,
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
  options?: { maxWait: number },
): Promise<T> {
  return prisma.$transaction(async (transaction) => {
    await lockConversationWrite(transaction, id);
    return operation(transaction);
  }, { isolationLevel: "ReadCommitted", ...options });
}
