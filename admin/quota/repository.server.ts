import { createHash, randomUUID } from "node:crypto";
import type { Prisma, RomanQuotaSettings } from "@prisma/client";
import { ConversationError, QuotaError } from "../conversations/errors.server";
import prisma from "../db.server";
import { lockSqlResource } from "../sql-lock.server";
import { readQuotaSpend } from "./spend.server";

const hourMs = 60 * 60_000;
const idleMs = 30 * 60_000;
const singletonId = 1;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;

export type QuotaSettings = {
  sessionsPerHour: number;
  softSpendUsd: number;
  hardSpendUsd: number;
  sessionSpendUsd: number;
  revision: number;
};

function settingsDto(row: RomanQuotaSettings): QuotaSettings {
  return {
    sessionsPerHour: row.sessionsPerHour,
    softSpendUsd: Number(row.softSpendUsd),
    hardSpendUsd: Number(row.hardSpendUsd),
    sessionSpendUsd: Number(row.sessionSpendUsd),
    revision: row.revision,
  };
}

function settingsRow(tx: Prisma.TransactionClient) {
  return tx.romanQuotaSettings.findUniqueOrThrow({ where: { id: singletonId } });
}

function sessionsLastHour(tx: Prisma.TransactionClient, now: Date) {
  return tx.romanSession.count({
    where: { startedAt: { gt: new Date(now.getTime() - hourMs), lte: now } },
  });
}

export async function readQuotaDashboard(now = new Date()) {
  return prisma.$transaction(async (tx) => {
    const [row, count, spend] = await Promise.all([
      settingsRow(tx), sessionsLastHour(tx, now), readQuotaSpend(tx, { now }),
    ]);
    return {
      settings: settingsDto(row), sessionsLastHour: count,
      spendLast24HoursUsd: spend.rollingUsd, unpricedLast24Hours: spend.rollingUnpriced,
    };
  }, { isolationLevel: "Snapshot" });
}

export async function updateQuotaSettings(input: QuotaSettings): Promise<QuotaSettings> {
  const { sessionsPerHour, softSpendUsd, hardSpendUsd, sessionSpendUsd, revision } = input;
  if (!Number.isInteger(revision) || revision < 1 || revision >= 2_147_483_647 ||
      !Number.isInteger(sessionsPerHour) || sessionsPerHour < 0 || sessionsPerHour > 2_147_483_647 ||
      ![softSpendUsd, hardSpendUsd, sessionSpendUsd].every(value =>
        Number.isFinite(value) && value >= 0 && value <= 999_999_999.99 && Number(value.toFixed(2)) === value) ||
      softSpendUsd > hardSpendUsd) {
    throw new ConversationError(400, "Enter nonnegative limits. Use whole sessions and USD amounts to the nearest cent, with the soft cap at or below the hard cap.");
  }
  const result = await prisma.romanQuotaSettings.updateMany({
    where: { id: singletonId, revision },
    data: { sessionsPerHour, softSpendUsd, hardSpendUsd, sessionSpendUsd, revision: { increment: 1 } },
  });
  if (result.count !== 1) throw new ConversationError(409, "The limits have changed. Reload before saving.");
  return { sessionsPerHour, softSpendUsd, hardSpendUsd, sessionSpendUsd, revision: revision + 1 };
}

// Independently domain-separate the fallback from the authenticated Gallery or
// chat bearer. Used only for pre-profile clients and previously stored chats.
export function legacyRomanProfileToken(credentialHash: string) {
  return createHash("sha256").update(`roman-profile-v1:${credentialHash}`).digest("base64url");
}

export async function resolveRomanProfile(
  tx: Prisma.TransactionClient, shop: string, origin: string, sessionToken: string,
): Promise<string> {
  if (typeof sessionToken !== "string" || sessionToken.length !== 43 || !tokenPattern.test(sessionToken))
    throw new ConversationError(401, "Roman session authorization failed.");
  const tokenHash = createHash("sha256").update(sessionToken).digest("hex");
  const select = { id: true, shop: true, origin: true };
  let profile = await tx.romanProfile.findUnique({ where: { tokenHash }, select });
  if (!profile) {
    // Races on first use (including simultaneous tabs) share one registration.
    await lockSqlResource(tx, `RomanProfile:${tokenHash}`);
    profile = await tx.romanProfile.findUnique({ where: { tokenHash }, select });
    if (!profile) profile = await tx.romanProfile.create({
      data: { id: randomUUID(), tokenHash, shop, origin }, select,
    });
  }
  if (profile.shop !== shop || profile.origin !== origin)
    throw new ConversationError(401, "Roman session authorization failed.");
  return profile.id;
}

function latestSession(tx: Prisma.TransactionClient, profileId: string, initiatedAt?: Date) {
  return tx.romanSession.findFirst({
    where: { profileId, ...(initiatedAt && { startedAt: { lte: initiatedAt } }) },
    orderBy: { startedAt: "desc" },
  });
}

function reachedSpend(estimateUsd: number, capUsd: number) {
  if (!Number.isFinite(estimateUsd) || estimateUsd < 0) throw new Error("Invalid Roman quota spend estimate.");
  // Prices include fractions of a cent. Remove binary-sum noise near the
  // threshold without rounding to the two decimals used in the admin form.
  return Number(estimateUsd.toFixed(9)) >= capUsd;
}

function checkSpend(settings: QuotaSettings, rollingUsd: number, sessionUsd: number) {
  if (reachedSpend(rollingUsd, settings.hardSpendUsd)) throw new QuotaError("hard_spend");
  if (reachedSpend(sessionUsd, settings.sessionSpendUsd)) throw new QuotaError("session_spend");
}

async function admitProfile(tx: Prisma.TransactionClient, profileId: string, at?: Date) {
  // Serialize rollover and idle-clock changes per browser. Unrelated shoppers
  // share a lock only when they compete for a new global admission.
  const [profile] = await tx.$queryRaw<{ now: Date }[]>`
    DECLARE @lockedProfile NVARCHAR(36);
    SELECT @lockedProfile = [id] FROM [dbo].[RomanProfile] WITH (UPDLOCK, ROWLOCK)
    WHERE [id] = ${profileId};
    SELECT SYSUTCDATETIME() AS [now] WHERE @lockedProfile IS NOT NULL;
  `;
  if (!profile) throw new Error("Roman session profile does not exist.");
  let now = at ?? profile.now;
  const current = await latestSession(tx, profileId);
  if (current && now.getTime() - current.lastActivityAt.getTime() < idleMs) {
    const [row, spend] = await Promise.all([
      settingsRow(tx), readQuotaSpend(tx, { now, sessionId: current.id }),
    ]);
    checkSpend(settingsDto(row), spend.rollingUsd, spend.sessionUsd);
    if (now > current.lastActivityAt)
      await tx.romanSession.update({ where: { id: current.id }, data: { lastActivityAt: now } });
    return { sessionId: current.id, admittedAt: now };
  }

  // Hold the singleton row until both this reservation and the caller's new
  // work commit. RCSI readers can still check limits in already active sessions.
  const [row] = await tx.$queryRaw<(RomanQuotaSettings & { now: Date })[]>`
    DECLARE @lockedSettings INT;
    SELECT @lockedSettings = [id] FROM [dbo].[RomanQuotaSettings] WITH (UPDLOCK, ROWLOCK)
    WHERE [id] = ${singletonId};
    SELECT *, SYSUTCDATETIME() AS [now] FROM [dbo].[RomanQuotaSettings] WHERE [id] = @lockedSettings;
  `;
  if (!row) throw new Error("Roman quota settings are missing.");
  now = at ?? row.now;
  const settings = settingsDto(row);
  if (await sessionsLastHour(tx, now) >= settings.sessionsPerHour) throw new QuotaError("hourly_sessions");
  const spend = await readQuotaSpend(tx, { now });
  checkSpend(settings, spend.rollingUsd, 0);
  if (reachedSpend(spend.rollingUsd, settings.softSpendUsd)) throw new QuotaError("soft_spend");
  const session = await tx.romanSession.create({
    data: { id: randomUUID(), profileId, startedAt: now, lastActivityAt: now }, select: { id: true },
  });
  return { sessionId: session.id, admittedAt: now };
}

export async function admitRomanSession(
  tx: Prisma.TransactionClient, shop: string, origin: string, sessionToken: string, now?: Date,
) {
  const profileId = await resolveRomanProfile(tx, shop, origin, sessionToken);
  const { sessionId } = await admitProfile(tx, profileId, now);
  return { profileId, sessionId };
}

/** Called in the same transaction as new customer work, after idempotency checks. */
export async function assertTurnQuota(tx: Prisma.TransactionClient, conversationId: string, now?: Date) {
  const chat = await tx.conversation.findUniqueOrThrow({
    where: { id: conversationId },
    select: { romanProfileId: true },
  });
  let profileId = chat.romanProfileId;
  if (!profileId) {
    // A still-authorized pre-rollout chat can send directly without a new bootstrap.
    // Recheck under its row lock before binding to a legacy profile permanently.
    await tx.$queryRaw`SELECT [id] FROM [dbo].[Conversation] WITH (UPDLOCK, ROWLOCK) WHERE [id] = ${conversationId}`;
    const legacy = await tx.conversation.findUniqueOrThrow({
      where: { id: conversationId },
      select: { shop: true, origin: true, romanProfileId: true, credentialHash: true, galleryOwner: { select: { tokenHash: true } } },
    });
    profileId = legacy.romanProfileId;
    if (!profileId) {
      const token = legacyRomanProfileToken(legacy.galleryOwner?.tokenHash ?? legacy.credentialHash);
      profileId = await resolveRomanProfile(tx, legacy.shop, legacy.origin, token);
      // Budget bookkeeping must not update the transcript timestamp or revision.
      await tx.$executeRaw`UPDATE [dbo].[Conversation] SET [romanProfileId] = ${profileId} WHERE [id] = ${conversationId}`;
    }
  }
  const { admittedAt } = await admitProfile(tx, profileId, now);
  return admittedAt;
}

export function enforceTurnQuota(conversationId: string, now?: Date) {
  return prisma.$transaction(async tx => {
    await assertTurnQuota(tx, conversationId, now);
  }, { isolationLevel: "ReadCommitted" });
}

/** Check active provider work without turning heartbeats/polls into shopper activity. */
export async function assertCurrentSpend(
  tx: Prisma.TransactionClient, conversationId: string, now = new Date(), initiatedAt?: Date,
) {
  const chat = await tx.conversation.findUniqueOrThrow({
    where: { id: conversationId }, select: { romanProfileId: true },
  });
  const current = chat.romanProfileId ? await latestSession(tx, chat.romanProfileId, initiatedAt) : null;
  const [row, spend] = await Promise.all([
    settingsRow(tx), readQuotaSpend(tx, { now, sessionId: current?.id, conversationId }),
  ]);
  checkSpend(settingsDto(row), spend.rollingUsd, spend.sessionUsd);
}
