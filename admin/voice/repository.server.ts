import { randomUUID } from "node:crypto";
import type { Prisma, VoiceSession, VoiceTranscript } from "@prisma/client";
import type { VoiceTranscriptFragment } from "../../shared/voice-transcript";
import { isVoiceCloseReason, type VoiceCloseReason, type VoiceEventPart } from "../../shared/voice";
import type { QuestionPart } from "../../shared/questions";
import { ROMAN_WELCOME_QUESTION } from "../prompts/shared.server";
import { estimateVoiceUsage } from "../pricing/estimate.server";
import { assertCurrentSpend, assertTurnQuota } from "../quota/repository.server";
import { reserveProviderSpend } from "../quota/reservation.server";
import { VOICE_MODEL } from "./provider.server";
import prisma from "../db.server";
import { ConversationError } from "../conversations/errors.server";
import { withConversationWrite } from "../conversations/transaction.server";
import { lockSqlResource } from "../sql-lock.server";
import { hasStorefrontCapacity } from "../quota/storefront-capacity.server";

export const VOICE_LEASE_MS = 45_000;
export const VOICE_CAPACITY = 50;
const VOICE_DURATION_MS = 2 * 60 * 60 * 1_000;
// Include Live's 15-second setup charge and time to drain the final receipt.
const VOICE_LIABILITY_MS = VOICE_DURATION_MS + 30_000;
const MAX_EARLY_VOICE_CANCELLATIONS = 16;
// Each process has exactly one identity for the lifetime of its sideband sockets.
export const voiceOwnerId = randomUUID();
const activeStatuses = ["starting", "active"];
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireUuid(value: string) {
  if (!uuidPattern.test(value))
    throw new ConversationError(400, "Invalid voice session identifier.");
}

async function requireConversation(
  transaction: Prisma.TransactionClient,
  id: string,
) {
  requireUuid(id);
  const conversation = await transaction.conversation.findUnique({
    where: { id },
    select: { status: true, pendingRequestId: true, nextSequence: true, romanProfileId: true, shop: true },
  });
  if (!conversation)
    throw new ConversationError(404, "This chat could not be found.");
  return conversation;
}

async function requireSession(
  transaction: Prisma.TransactionClient,
  conversationId: string,
  voiceId: string,
  clientId?: string,
) {
  requireUuid(voiceId);
  if (clientId !== undefined) requireUuid(clientId);
  const session = await transaction.voiceSession.findUnique({
    where: { id: voiceId },
  });
  if (
    !session ||
    session.conversationId !== conversationId ||
    (clientId !== undefined && session.clientId !== clientId)
  )
    throw new ConversationError(404, "This voice session could not be found.");
  return session;
}

function requireActiveSession(session: VoiceSession) {
  if (!activeStatuses.includes(session.status))
    throw new ConversationError(
      409,
      "This voice session has ended. Start voice again to reconnect.",
    );
}

function requireActiveConversation(status: string) {
  if (status !== "active")
    throw new ConversationError(
      409,
      "This chat has ended. Start a new chat to continue.",
    );
}

/** Text and voice writers hold the conversation row before recovering its lease. */
export function expiredVoiceSessionWhere(
  now = new Date(),
): Prisma.VoiceSessionWhereInput {
  return {
    status: { in: activeStatuses },
    leaseExpiresAt: { lte: now },
  };
}

export async function expireVoiceSessions(
  transaction: Prisma.TransactionClient,
  conversationId: string,
  now = new Date(),
) {
  const expired = await transaction.voiceSession.findMany({
    where: {
      conversationId,
      ...expiredVoiceSessionWhere(now),
    },
  });
  for (const session of expired)
    await closeSession(
      transaction,
      session,
      {
        status: "failed",
        error: "Voice disconnected. Start voice again to reconnect.",
        closeReason: "transport_lost",
      },
      now,
    );
}

/** Healthy reads never acquire a writer; the transaction rechecks a stale probe. */
export async function recoverVoiceSessions(conversationId: string) {
  const stale = await prisma.voiceSession.findFirst({
    where: { conversationId, ...expiredVoiceSessionWhere() },
    select: { id: true },
  });
  if (stale)
    await withConversationWrite(conversationId, (transaction) =>
      expireVoiceSessions(transaction, conversationId),
    );
}

// A cancellation before reservation has no owner or provider and its original
// lease and close time equal its creation time. Reserved sessions always begin
// with a positive lease, including older rows that predate owner tracking.
async function requireEarlyCancellationCapacity(
  transaction: Prisma.TransactionClient,
  conversationId: string,
) {
  const timestamp = transaction.voiceSession.fields.createdAt;
  const cancellations = await transaction.voiceSession.findMany({
    where: {
      conversationId,
      status: { in: ["closed", "failed"] },
      ownerId: null,
      providerId: null,
      closedAt: { equals: timestamp },
      leaseExpiresAt: { equals: timestamp },
    },
    orderBy: { createdAt: "desc" },
    take: MAX_EARLY_VOICE_CANCELLATIONS,
    select: { id: true },
  });
  if (cancellations.length === MAX_EARLY_VOICE_CANCELLATIONS)
    throw new ConversationError(429, "This chat reached its voice cancellation limit. Start a new chat to use voice.");
}

// Commit expiry recovery even when the requested operation then reports a conflict.
// Other failures roll back. Each operation validates before making its own writes.
async function voiceTransaction<T>(
  conversationId: string,
  operation: (transaction: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  requireUuid(conversationId);
  const result = await withConversationWrite(conversationId, async (transaction) => {
    try {
      return { value: await operation(transaction) };
    } catch (error) {
      // Admission and heartbeat denials roll back session activity and lease renewals.
      if (error instanceof ConversationError && error.status !== 429) return { error };
      throw error;
    }
  });
  if ("error" in result) throw result.error;
  return result.value;
}

export async function reserveVoiceSession(
  conversationId: string,
  { voiceId, clientId }: { voiceId: string; clientId: string },
): Promise<{ session: VoiceSession; created: boolean }> {
  requireUuid(voiceId);
  requireUuid(clientId);
  return voiceTransaction(conversationId, async (transaction) => {
    const conversation = await requireConversation(transaction, conversationId);
    const now = new Date();
    await expireVoiceSessions(transaction, conversationId, now);
    requireActiveConversation(conversation.status);
    const existing = await transaction.voiceSession.findUnique({
      where: { id: voiceId },
    });
    if (existing) {
      if (
        existing.conversationId !== conversationId ||
        existing.clientId !== clientId
      )
        throw new ConversationError(
          409,
          "That voice request belongs to another session.",
        );
      return { session: existing, created: false };
    }
    // Once full, a new start could outrun a stop we can no longer record.
    await requireEarlyCancellationCapacity(transaction, conversationId);
    if (conversation.pendingRequestId)
      throw new ConversationError(
        409,
        "Wait for Roman's reply before starting voice.",
      );
    if (
      await transaction.voiceSession.findFirst({
        where: { conversationId, status: { in: activeStatuses } },
      })
    )
      throw new ConversationError(409, "Voice is already active in this chat.");
    const admittedAt = await assertTurnQuota(transaction, conversationId);
    await lockSqlResource(transaction, "RomanVoiceCapacity");
    const occupied = await transaction.voiceSession.findMany({
      where: { status: { in: activeStatuses }, leaseExpiresAt: { gt: new Date() } },
      select: { conversation: { select: { romanProfileId: true, shop: true } } },
      take: VOICE_CAPACITY,
    });
    if (conversation.romanProfileId && occupied.some((entry) =>
      entry.conversation.romanProfileId === conversation.romanProfileId))
      throw new ConversationError(429, "Voice is already active in another chat. End that call before starting a new one.");

    const usedByShop = new Map<string, number>();
    for (const { conversation: { shop } } of occupied)
      usedByShop.set(shop, (usedByShop.get(shop) ?? 0) + 1);
    if (!await hasStorefrontCapacity(transaction, conversation.shop, VOICE_CAPACITY, usedByShop))
      throw new ConversationError(429, "Roman is helping other customers. Try voice again shortly.");
    const session = await transaction.voiceSession.create({
      data: {
        id: voiceId,
        ownerId: voiceOwnerId,
        conversationId,
        clientId,
        createdAt: admittedAt,
        leaseExpiresAt: new Date(admittedAt.getTime() + VOICE_LEASE_MS),
      },
    });
    await transaction.conversation.update({
      where: { id: conversationId },
      data: { revision: { increment: 1 } },
    });
    return { session, created: true };
  });
}

/** The next operation is the provider create, which can bill before a browser connects. */
export function reserveVoiceProviderSpend(conversationId: string, voiceId: string, clientId: string) {
  return voiceTransaction(conversationId, async (transaction) => {
    const conversation = await requireConversation(transaction, conversationId);
    const session = await requireSession(transaction, conversationId, voiceId, clientId);
    requireActiveConversation(conversation.status);
    if (session.status !== "starting" || session.ownerId !== voiceOwnerId ||
        session.leaseExpiresAt.getTime() <= Date.now())
      throw new ConversationError(409, "This voice session has ended. Start voice again to reconnect.");
    const { usd } = estimateVoiceUsage({
      model: VOICE_MODEL,
      createdAt: session.createdAt,
      usageSeconds: VOICE_LIABILITY_MS / 1_000,
    });
    if (usd === null) throw new Error("Voice reservation requires a verified rate.");
    await reserveProviderSpend({
      id: voiceId,
      kind: "voice",
      conversationId,
      initiatedAt: session.createdAt,
      usd,
      maxDurationMs: VOICE_LIABILITY_MS,
    }, transaction);
  });
}

/** Prefer a live connection; otherwise retain the latest terminal state for its owner. */
export async function getVoiceState(
  conversationId: string,
): Promise<VoiceSession | null> {
  await requireConversation(prisma, conversationId);
  await recoverVoiceSessions(conversationId);
  return (
    (await prisma.voiceSession.findFirst({
      where: { conversationId, status: { in: activeStatuses } },
    })) ??
    prisma.voiceSession.findFirst({
      where: { conversationId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    })
  );
}

export async function activateVoiceSession(
  conversationId: string,
  voiceId: string,
  clientId: string,
  providerId: string,
): Promise<VoiceSession> {
  if (typeof providerId !== "string" || !/^[\w.-]{1,200}$/.test(providerId))
    throw new ConversationError(400, "Invalid voice provider session.");
  return voiceTransaction(conversationId, async (transaction) => {
    const conversation = await requireConversation(transaction, conversationId);
    await expireVoiceSessions(transaction, conversationId);
    const session = await requireSession(
      transaction,
      conversationId,
      voiceId,
      clientId,
    );
    requireActiveConversation(conversation.status);
    requireActiveSession(session);
    if (session.providerId && session.providerId !== providerId)
      throw new ConversationError(
        409,
        "This voice session is already connected.",
      );
    if (session.status === "active") return session;
    const updated = await transaction.voiceSession.update({
      where: { id: voiceId },
      data: { status: "active", providerId, model: VOICE_MODEL },
    });
    await transaction.conversation.update({
      where: { id: conversationId },
      data: { revision: { increment: 1 } },
    });
    return updated;
  });
}

function voiceEventRequestId(voiceId: string, event: "started" | "ended") {
  return `voice:${voiceId}:${event}`;
}

async function appendVoiceEvent(
  transaction: Prisma.TransactionClient,
  session: VoiceSession,
  event: VoiceEventPart["event"],
  occurredAt = new Date(),
) {
  const terminal = event !== "started";
  const requestId = voiceEventRequestId(
    session.id,
    terminal ? "ended" : "started",
  );
  const identity = {
    conversationId: session.conversationId,
    requestId,
    role: "context",
  };
  if (
    await transaction.conversationMessage.findUnique({
      where: { conversationId_requestId_role: identity },
    })
  )
    return false;
  if (
    terminal &&
    !(await transaction.conversationMessage.findUnique({
      where: {
        conversationId_requestId_role: {
          ...identity,
          requestId: voiceEventRequestId(session.id, "started"),
        },
      },
    }))
  )
    return;
  const conversation = await transaction.conversation.update({
    where: { id: session.conversationId },
    data: { nextSequence: { increment: 1 }, revision: { increment: 1 } },
  });
  await transaction.conversationMessage.create({
    data: {
      id: randomUUID(),
      ...identity,
      sequence: conversation.nextSequence - 1,
      status: "complete",
      partsJson: JSON.stringify([
        { type: "voice_event", version: 1, voiceId: session.id, event },
      ]),
      createdAt: occurredAt,
      completedAt: occurredAt,
    },
  });
  return true;
}

/** Only the service's provider-started + browser-ready gate calls this. */
export async function markVoiceStarted(
  conversationId: string,
  voiceId: string,
  clientId: string,
  offerWelcome = false,
): Promise<void> {
  await voiceTransaction(conversationId, async (transaction) => {
    const conversation = await requireConversation(transaction, conversationId);
    await expireVoiceSessions(transaction, conversationId);
    const session = await requireSession(
      transaction,
      conversationId,
      voiceId,
      clientId,
    );
    requireActiveConversation(conversation.status);
    if (session.status !== "active" || !session.providerId)
      throw new ConversationError(409, "Voice is not connected.");
    await assertCurrentSpend(transaction, conversationId, undefined, session.createdAt);
    const started = await appendVoiceEvent(transaction, session, "started");
    if (!started || !offerWelcome) return;
    const messages = await transaction.conversationMessage.findMany({
      where: { conversationId },
      select: { role: true, partsJson: true },
    });
    if (
      messages.some(
        (message) =>
          message.role === "user" ||
          message.role === "assistant" ||
          (JSON.parse(message.partsJson) as { type: string }[]).some(
            (part) => part.type === "question",
          ),
      ) ||
      (await transaction.voiceTranscript.findFirst({
        where: {
          conversationId,
          OR: [{ role: "user" }, { voiceId: { not: voiceId } }],
        },
      }))
    )
      return;
    const updated = await transaction.conversation.update({
      where: { id: conversationId },
      data: { nextSequence: { increment: 1 }, revision: { increment: 1 } },
    });
    const invocationId = randomUUID();
    const messageId = randomUUID();
    const now = new Date();
    const question: QuestionPart = {
      type: "question",
      version: 1,
      invocationId,
      question: ROMAN_WELCOME_QUESTION.question,
      answers: [...ROMAN_WELCOME_QUESTION.answers],
      voiceReply: { voiceId, afterSequence: updated.nextSequence },
    };
    await transaction.conversationMessage.create({
      data: {
        id: messageId,
        conversationId,
        requestId: `voice:${voiceId}:welcome`,
        sequence: updated.nextSequence - 1,
        role: "context",
        status: "complete",
        partsJson: JSON.stringify([question]),
        createdAt: now,
        completedAt: now,
      },
    });
    await transaction.toolInvocation.create({
      data: {
        id: invocationId,
        conversationId,
        assistantId: messageId,
        providerCallId: `voice:${voiceId}:welcome`,
        name: "ask_question",
        argumentsJson: JSON.stringify(ROMAN_WELCOME_QUESTION),
        status: "complete",
        completedAt: now,
      },
    });
  });
}

export async function heartbeatVoiceSession(
  conversationId: string,
  voiceId: string,
  clientId: string,
): Promise<VoiceSession> {
  requireUuid(conversationId);
  requireUuid(voiceId);
  requireUuid(clientId);
  return voiceTransaction(conversationId, async (transaction) => {
    // Check after locking the conversation. A heartbeat that waited for another
    // write cannot revive a lease that has already expired.
    const now = new Date();
    const proposedExpiry = new Date(now.getTime() + VOICE_LEASE_MS);
    const [renewed] = await transaction.$queryRaw<VoiceSession[]>`
      UPDATE [dbo].[VoiceSession]
      SET [leaseExpiresAt] = CASE
        WHEN DATEADD(millisecond, ${VOICE_DURATION_MS}, [createdAt]) < ${proposedExpiry}
        THEN DATEADD(millisecond, ${VOICE_DURATION_MS}, [createdAt])
        ELSE ${proposedExpiry}
      END
      OUTPUT INSERTED.*
      WHERE [id] = ${voiceId} AND [conversationId] = ${conversationId}
        AND [clientId] = ${clientId} AND [status] IN (N'starting', N'active')
        AND [leaseExpiresAt] > ${now} AND [ownerId] = ${voiceOwnerId}
        AND EXISTS (
          SELECT 1 FROM [dbo].[Conversation]
          WHERE [id] = ${conversationId} AND [status] = N'active'
        );
    `;
    if (renewed) {
      await assertCurrentSpend(transaction, conversationId, undefined, renewed.createdAt);
      return renewed;
    }

    // Only rejected renewals need to diagnose ownership and commit recovery.
    const conversation = await requireConversation(transaction, conversationId);
    await expireVoiceSessions(transaction, conversationId, now);
    const session = await requireSession(
      transaction,
      conversationId,
      voiceId,
      clientId,
    );
    requireActiveConversation(conversation.status);
    requireActiveSession(session);
    throw new ConversationError(409, "This server does not own the voice connection.");
  });
}

type VoiceCloseOutcome = { status: "closed" | "failed"; error?: string; closeReason?: VoiceCloseReason };

function validateCloseOutcome(outcome: VoiceCloseOutcome) {
  if (
    !["closed", "failed"].includes(outcome.status) ||
    (outcome.closeReason !== undefined && !isVoiceCloseReason(outcome.closeReason)) ||
    (outcome.error !== undefined &&
      (typeof outcome.error !== "string" || outcome.error.length > 500))
  )
    throw new ConversationError(400, "Invalid voice session outcome.");
}

export async function closeVoiceSession(
  conversationId: string,
  voiceId: string,
  clientId: string,
  outcome: VoiceCloseOutcome = {
    status: "closed",
  },
): Promise<VoiceSession> {
  validateCloseOutcome(outcome);
  return voiceTransaction(conversationId, async (transaction) => {
    await requireConversation(transaction, conversationId);
    const session = await requireSession(
      transaction,
      conversationId,
      voiceId,
      clientId,
    );
    return closeSession(transaction, session, outcome);
  });
}

async function closeSession(
  transaction: Prisma.TransactionClient,
  session: VoiceSession,
  outcome: VoiceCloseOutcome,
  closedAt = new Date(),
): Promise<VoiceSession> {
  if (!activeStatuses.includes(session.status)) return session;
  const updated = await transaction.voiceSession.update({
    where: { id: session.id },
    data: {
      status: outcome.status,
      error: outcome.error ?? null,
      closeReason: outcome.closeReason ?? (outcome.status === "failed" ? "error" : "user_stop"),
      closedAt,
    },
  });
  await transaction.conversation.update({
    where: { id: session.conversationId },
    data: { revision: { increment: 1 } },
  });
  await appendVoiceEvent(
    transaction,
    updated,
    outcome.status === "closed" ? "ended" : "disconnected",
    closedAt,
  );
  return updated;
}

/** End chat shares the same terminal event owner as stop and lease recovery. */
export async function closeConversationVoiceSessions(
  transaction: Prisma.TransactionClient,
  conversationId: string,
) {
  const sessions = await transaction.voiceSession.findMany({
    where: { conversationId, status: { in: activeStatuses } },
  });
  for (const session of sessions)
    await closeSession(transaction, session, { status: "closed" });
}

/** A stop may arrive before start. Persist that request so a late start cannot reconnect. */
export async function cancelVoiceSession(
  conversationId: string,
  voiceId: string,
  clientId: string,
  outcome: VoiceCloseOutcome = { status: "closed" },
  locateOwner = false,
): Promise<VoiceSession> {
  requireUuid(voiceId);
  requireUuid(clientId);
  validateCloseOutcome(outcome);
  return voiceTransaction(conversationId, async (transaction) => {
    const conversation = await requireConversation(transaction, conversationId);
    const existing = await transaction.voiceSession.findUnique({
      where: { id: voiceId },
    });
    if (existing) {
      if (
        existing.conversationId !== conversationId ||
        existing.clientId !== clientId
      )
        throw new ConversationError(
          404,
          "This voice session could not be found.",
        );
      // A control received on another server must drain the owner's sideband
      // before releasing the slot. A stop that beats startup is a tombstone.
      if (locateOwner && existing.ownerId && activeStatuses.includes(existing.status) &&
          existing.leaseExpiresAt > new Date()) return existing;
      return closeSession(transaction, existing, outcome);
    }
    requireActiveConversation(conversation.status);
    await requireEarlyCancellationCapacity(transaction, conversationId);
    const now = new Date();
    const cancelled = await transaction.voiceSession.create({
      data: {
        id: voiceId,
        conversationId,
        clientId,
        status: outcome.status,
        error: outcome.error ?? null,
        closeReason: outcome.closeReason ?? (outcome.status === "failed" ? "error" : "user_stop"),
        createdAt: now,
        closedAt: now,
        leaseExpiresAt: now,
      },
    });
    await transaction.conversation.update({
      where: { id: conversationId },
      data: { revision: { increment: 1 } },
    });
    return cancelled;
  });
}

export interface VoiceTranscriptInput {
  providerEventId: string;
  role: "user" | "assistant";
  text: string;
  startMs: number;
  endMs: number;
}

function parseTranscript(value: unknown): VoiceTranscriptInput {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ConversationError(400, "Invalid voice caption.");
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).length !== 5 ||
    typeof input.providerEventId !== "string" ||
    !/^[\w.:-]{1,200}$/.test(input.providerEventId) ||
    (input.role !== "user" && input.role !== "assistant") ||
    typeof input.text !== "string" ||
    !input.text.length ||
    input.text.length > 2000 ||
    typeof input.startMs !== "number" ||
    !Number.isFinite(input.startMs) ||
    input.startMs < 0 ||
    typeof input.endMs !== "number" ||
    !Number.isFinite(input.endMs) ||
    input.endMs < input.startMs ||
    input.endMs > Number.MAX_SAFE_INTEGER
  )
    throw new ConversationError(400, "Invalid voice caption.");
  return input as unknown as VoiceTranscriptInput;
}

function fragment(row: VoiceTranscript): VoiceTranscriptFragment {
  if (row.role !== "user" && row.role !== "assistant")
    throw new Error("Invalid stored voice caption role.");
  return {
    id: row.id,
    voiceId: row.voiceId,
    providerEventId: row.providerEventId,
    sequence: row.sequence,
    role: row.role,
    text: row.text,
    startMs: row.startMs,
    endMs: row.endMs,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Server sideband only. Customer API routes must never accept transcript uploads. */
export async function appendVoiceTranscript(
  conversationId: string,
  voiceId: string,
  value: unknown,
): Promise<VoiceTranscriptFragment> {
  const input = parseTranscript(value);
  return voiceTransaction(conversationId, async (transaction) => {
    const conversation = await requireConversation(transaction, conversationId);
    await expireVoiceSessions(transaction, conversationId);
    const session = await requireSession(transaction, conversationId, voiceId);
    requireActiveConversation(conversation.status);
    requireActiveSession(session);
    const existing = await transaction.voiceTranscript.findUnique({
      where: {
        voiceId_providerEventId: {
          voiceId,
          providerEventId: input.providerEventId,
        },
      },
    });
    if (existing) {
      if (
        existing.role !== input.role ||
        existing.text !== input.text ||
        existing.startMs !== input.startMs ||
        existing.endMs !== input.endMs
      )
        throw new ConversationError(
          409,
          "A voice caption ID was reused with different content.",
        );
      return fragment(existing);
    }
    const row = await transaction.voiceTranscript.create({
      data: {
        id: randomUUID(),
        voiceId,
        conversationId,
        sequence: conversation.nextSequence,
        ...input,
      },
    });
    const updated = await transaction.conversation.updateMany({
      where: { id: conversationId },
      data: { nextSequence: { increment: 1 }, revision: { increment: 1 } },
    });
    if (updated.count !== 1) throw new Error("The locked voice caption conversation disappeared.");
    return fragment(row);
  });
}

export async function listVoiceTranscripts(
  conversationId: string,
): Promise<VoiceTranscriptFragment[]> {
  requireUuid(conversationId);
  return (
    await prisma.voiceTranscript.findMany({
      where: { conversationId },
      orderBy: { sequence: "asc" },
    })
  ).map(fragment);
}
