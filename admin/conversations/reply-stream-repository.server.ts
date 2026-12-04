import { randomUUID } from "node:crypto";
import prisma from "../db.server";
import { ConversationError } from "./errors.server";
import { customerContentCutoff } from "../retention/cutoff.server";
import type { ProductGuideKind } from "../../shared/product-guides";
import type { ReplyDraftContent } from "../../shared/reply-stream";

export interface ReplyProgress {
  streamRevision: number;
  readingGuides?: ProductGuideKind[];
  draftRevision: number;
  attempt: number;
  draft: ReplyDraftContent | null;
}

export function saveReplyProgress(assistantId: string, progress: ReplyProgress) {
  // A delayed preview write must never restore cleared state after settlement.
  return prisma.conversationMessage.updateMany({
    where: { id: assistantId, status: "pending", conversation: { status: "active", createdAt: { gt: customerContentCutoff() } } },
    data: { streamStateJson: JSON.stringify(progress) },
  });
}

export async function readReplyProgress(id: string, requestId: string) {
  const message = await prisma.conversationMessage.findFirst({
    where: { conversationId: id, requestId, role: { in: ["assistant", "context"] }, status: "pending", conversation: { status: "active", createdAt: { gt: customerContentCutoff() } } },
    select: { id: true, role: true, streamStateJson: true },
  });
  if (!message) return;
  return { assistantId: message.id, voice: message.role === "context",
    progress: message.streamStateJson ? JSON.parse(message.streamStateJson) as ReplyProgress : undefined };
}

export async function pollReplyStream(assistantId: string) {
  const [row] = await prisma.$queryRaw<{ revision: number; streamStateJson: string | null }[]>`
    SELECT c.revision, m.streamStateJson FROM dbo.ConversationMessage m
    JOIN dbo.Conversation c ON c.id = m.conversationId AND c.pendingRequestId = m.requestId
    WHERE m.id = ${assistantId} AND m.status = 'pending' AND c.status = 'active'
      AND c.pendingTurnExpiresAt > SYSUTCDATETIME() AND c.createdAt > ${customerContentCutoff()}`;
  if (row) return { revision: row.revision,
    progress: row.streamStateJson ? JSON.parse(row.streamStateJson) as ReplyProgress : undefined };
}

export async function claimReplyStream(id: string) {
  const subscriptionId = randomUUID();
  // Bounded cleanup also reclaims connections whose Node process exited.
  await prisma.$executeRaw`DELETE TOP (16) FROM dbo.ReplyStreamSubscription WHERE expiresAt <= SYSUTCDATETIME()`;
  return prisma.$transaction(async (transaction) => {
    const [message] = await transaction.$queryRaw<{ id: string; revision: number }[]>`
      SELECT m.id, c.revision FROM dbo.Conversation c WITH (UPDLOCK, ROWLOCK)
      JOIN dbo.ConversationMessage m ON m.conversationId = c.id AND m.requestId = c.pendingRequestId
      WHERE c.id = ${id} AND c.status = 'active' AND m.role = 'assistant' AND m.status = 'pending'
        AND c.pendingTurnExpiresAt > SYSUTCDATETIME()`;
    if (!message) return;
    const inserted = await transaction.$executeRaw`
      INSERT INTO dbo.ReplyStreamSubscription (id, assistantId, expiresAt)
      SELECT ${subscriptionId}, ${message.id}, DATEADD(second, 100, SYSUTCDATETIME())
      WHERE (SELECT COUNT(*) FROM dbo.ReplyStreamSubscription
        WHERE assistantId = ${message.id} AND expiresAt > SYSUTCDATETIME()) < 4`;
    if (!inserted) throw new ConversationError(429, "This chat already has several open connections.");
    return { id: subscriptionId, assistantId: message.id, revision: message.revision };
  });
}

export function releaseReplyStream(id: string) {
  return prisma.replyStreamSubscription.deleteMany({ where: { id } });
}
