import type { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { ConversationError } from "./errors.server";

/** Keep lifecycle, sequence and browser claims ordered for this chat only. */
export async function lockConversationWrite(transaction: Prisma.TransactionClient, id: string): Promise<boolean> {
  const [head] = await transaction.$queryRaw<{ liveTurn: boolean }[]>`
    SELECT CAST(CASE WHEN [pendingTurnExpiresAt] > SYSUTCDATETIME() THEN 1 ELSE 0 END AS bit) AS [liveTurn]
    FROM [dbo].[Conversation] WITH (UPDLOCK, ROWLOCK) WHERE [id] = ${id}
  `;
  return head?.liveTurn === true;
}

export function withConversationWrite<T>(
  id: string,
  operation: (transaction: Prisma.TransactionClient, liveTurn: boolean) => Promise<T>,
  options?: { maxWait: number },
): Promise<T> {
  return prisma.$transaction(async (transaction) => {
    const liveTurn = await lockConversationWrite(transaction, id);
    return operation(transaction, liveTurn);
  }, { isolationLevel: "ReadCommitted", ...options });
}

/** Fence advisor-owned writes with the exact live turn before changing customer state. */
export async function assertPendingAssistant(
  transaction: Prisma.TransactionClient,
  conversationId: string,
  assistantId: string,
): Promise<void> {
  const owners = await transaction.$queryRaw<{ id: string }[]>`
    SELECT m.[id]
    FROM [dbo].[Conversation] AS c WITH (UPDLOCK, ROWLOCK)
    JOIN [dbo].[ConversationMessage] AS m ON m.[conversationId] = c.[id]
      AND m.[requestId] = c.[pendingRequestId]
    WHERE c.[id] = ${conversationId} AND c.[status] = N'active' AND c.[pendingTurnExpiresAt] > SYSUTCDATETIME()
      AND m.[id] = ${assistantId} AND m.[status] = N'pending' AND m.[role] IN (N'assistant', N'context')
  `;
  if (!owners.length) throw new ConversationError(409, "This reply is no longer pending.");
}
