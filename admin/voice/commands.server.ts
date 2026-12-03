import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import type { JourneyInput } from "../../shared/conversation";
import type { VoiceSelectionInput } from "../../shared/questions";
import type { LiveVoice } from "../../shared/voice";
import {
  ConversationError,
  QuotaError,
  ServiceUnavailableError,
} from "../conversations/errors.server";
import { withConversationWrite } from "../conversations/transaction.server";
import prisma from "../db.server";

export type VoiceControl =
  | { kind: "ready"; input?: { requestId: string; text: string } }
  | { kind: "heartbeat" | "media" }
  | { kind: "stop"; reason?: "connection_lost" }
  | { kind: "answer"; input: VoiceSelectionInput }
  | { kind: "page"; input: JourneyInput }
  | { kind: "start"; offerHash: string; voice: LiveVoice };

type HandleControl = (
  conversationId: string,
  voiceId: string,
  clientId: string,
  control: VoiceControl,
) => Promise<string | null>;

const commandLifetimeMs = 30_000;
const maxBytes = 64 * 1024;
const disconnected = "Voice disconnected. Start voice again to reconnect.";
const pendingStates = ["queued", "running"];
let nextCleanup = 0;

export async function purgeExpiredVoiceControls() {
  if (Date.now() < nextCleanup) return;
  nextCleanup = Date.now() + 10_000;
  await prisma.$executeRaw`
    DELETE TOP (512) FROM [dbo].[VoiceCommand] WHERE [expiresAt] <= SYSUTCDATETIME()
  `;
}

export async function dispatchVoiceControl(
  conversationId: string,
  voiceId: string,
  clientId: string,
  control: VoiceControl,
): Promise<string | null> {
  const payload = JSON.stringify(control);
  if (Buffer.byteLength(payload) > maxBytes)
    throw new ConversationError(400, "This voice request is too large.");
  await purgeExpiredVoiceControls();
  const { id, expiresAt } = await withConversationWrite(
    conversationId,
    async (tx) => {
      const voice = await tx.voiceSession.findFirst({
        where: { id: voiceId, conversationId, clientId },
        select: { ownerId: true, status: true, leaseExpiresAt: true },
      });
      if (!voice)
        throw new ConversationError(
          404,
          "This voice session could not be found.",
        );
      const now = new Date();
      if (
        !voice.ownerId ||
        !["starting", "active"].includes(voice.status) ||
        voice.leaseExpiresAt <= now
      )
        throw new ConversationError(409, disconnected);
      const outstanding = {
        voiceId,
        state: { in: pendingStates },
        expiresAt: { gt: now },
      };
      if (control.kind === "stop") {
        // One independent stop slot remains available at full regular capacity.
        const stop = await tx.voiceCommand.findFirst({
          where: {
            voiceId,
            kind: "stop",
            errorStatus: null,
            expiresAt: { gt: now },
          },
          select: { id: true, expiresAt: true },
        });
        if (stop) return stop;
      } else if (
        (await tx.voiceCommand.count({
          where: { ...outstanding, kind: { not: "stop" } },
        })) >= 7
      ) {
        throw new ConversationError(
          429,
          "Too many pending voice requests. Try again shortly.",
        );
      }
      return tx.voiceCommand.create({
        data: {
          voiceId,
          kind: control.kind,
          payload,
          state: "queued",
          expiresAt: new Date(now.getTime() + commandLifetimeMs),
        },
        select: { id: true, expiresAt: true },
      });
    },
  );
  const sharedStop = control.kind === "stop";
  let pollMs = 60;
  try {
    while (Date.now() < expiresAt.getTime()) {
      await delay(pollMs);
      const row = await prisma.voiceCommand.findUnique({
        where: { id },
        select: { state: true, result: true, errorStatus: true },
      });
      if (!row) break;
      if (row.state === "done") {
        if (row.errorStatus !== null) {
          const failure = JSON.parse(row.result ?? "{}") as {
            quotaReason?: unknown;
            suspended?: boolean;
            message?: string;
          };
          const reason = failure.quotaReason;
          if (
            reason === "hourly_sessions" ||
            reason === "soft_spend" ||
            reason === "hard_spend" ||
            reason === "session_spend"
          )
            throw new QuotaError(reason);
          if (failure.suspended) throw new ServiceUnavailableError();
          throw new ConversationError(
            row.errorStatus,
            failure.message ?? disconnected,
          );
        }
        return row.result;
      }
      pollMs = Math.min(pollMs * 2, 250);
    }
    throw new ConversationError(409, disconnected);
  } finally {
    // Concurrent stops share their short-lived receipt. All other payloads,
    // including SDP answers, are removed as soon as the caller consumes them.
    if (!sharedStop) await prisma.voiceCommand.deleteMany({ where: { id } });
  }
}

interface Claimed {
  id: bigint;
  conversationId: string;
  voiceId: string;
  clientId: string;
  payload: string;
}

async function complete(row: Claimed, handle: HandleControl) {
  let result: string | null;
  let errorStatus: number | null = null;
  try {
    result = await handle(
      row.conversationId,
      row.voiceId,
      row.clientId,
      JSON.parse(row.payload) as VoiceControl,
    );
    if (result !== null && Buffer.byteLength(result) > maxBytes)
      throw new Error("Voice result exceeds limit");
  } catch (error) {
    errorStatus = error instanceof ConversationError ? error.status : 503;
    if (error instanceof QuotaError)
      result = JSON.stringify({ quotaReason: error.reason });
    else if (error instanceof ServiceUnavailableError)
      result = JSON.stringify({ suspended: true });
    else
      result = JSON.stringify({
        message:
          error instanceof ConversationError
            ? error.message.slice(0, 512)
            : disconnected,
      });
  }
  // updateMany tolerates a sender timing out while the owner drains the provider.
  await prisma.voiceCommand.updateMany({
    where: { id: row.id, state: "running" },
    data: { state: "done", result, errorStatus },
  });
}

// Only one batch claim per owner is in progress. Provider operations can wait
// for other controls (particularly stop), so start them in order and let each
// acknowledge its own result without stalling the next pump.
const polling = new Map<string, Promise<void>>();
export function runVoiceControls(
  ownerId: string,
  handle: HandleControl,
): Promise<void> {
  const previous = polling.get(ownerId);
  if (previous) return previous;
  const work = claim().finally(() => polling.delete(ownerId));
  polling.set(ownerId, work);
  return work;

  async function claim() {
    await purgeExpiredVoiceControls();
    const claimed = await prisma.$queryRaw<Claimed[]>`
      UPDATE c SET [state] = 'running', [payload] = NULL
      OUTPUT DELETED.[id], DELETED.[voiceId], DELETED.[payload], v.[conversationId], v.[clientId]
      FROM [dbo].[VoiceCommand] c JOIN [dbo].[VoiceSession] v ON v.[id] = c.[voiceId]
      WHERE c.[state] = 'queued' AND v.[ownerId] = ${ownerId} AND v.[status] IN ('starting','active')
        AND v.[leaseExpiresAt] > SYSUTCDATETIME() AND c.[expiresAt] > SYSUTCDATETIME()
        AND c.[id] IN (
          SELECT TOP (64) q.[id] FROM [dbo].[VoiceCommand] q
          JOIN [dbo].[VoiceSession] s ON s.[id] = q.[voiceId]
          WHERE q.[state] = 'queued' AND s.[ownerId] = ${ownerId} AND s.[status] IN ('starting','active')
            AND s.[leaseExpiresAt] > SYSUTCDATETIME() AND q.[expiresAt] > SYSUTCDATETIME()
          ORDER BY q.[id]
        )
    `;
    claimed.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const row of claimed) {
      void complete(row, handle).catch(() => {
        // A failed acknowledgement may represent completed provider work.
        // Never replay it. The sender times out and the command expires.
        console.error(
          "[Roman] Voice control acknowledgement could not be stored.",
        );
      });
    }
  }
}
