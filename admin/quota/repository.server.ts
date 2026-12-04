import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Prisma, type RomanQuotaSettings } from "@prisma/client";
import { ConversationError, QuotaError, ServiceUnavailableError, UnlinkedShopperError } from "../conversations/errors.server";
import prisma from "../db.server";
import { lockSqlResource } from "../sql-lock.server";
import { readQuotaSpend, readSessionExposureUsd } from "./spend.server";
import { hasStorefrontCapacity } from "./storefront-capacity.server";
import { assertTextSpendAdmission, type TextSpendSnapshot } from "./text-spend.server";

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

/** Bind @lockedSettings before reading settings or taking a new spend snapshot. */
export const quotaSettingsLockSql = Prisma.sql`
    DECLARE @lockedSettings INT;
    SELECT @lockedSettings = [id] FROM [dbo].[RomanQuotaSettings] WITH (UPDLOCK, ROWLOCK)
    WHERE [id] = ${singletonId};
`;

async function lockQuotaSettings(tx: Prisma.TransactionClient) {
  const [row] = await tx.$queryRaw<(RomanQuotaSettings & { now: Date })[]>`
    ${quotaSettingsLockSql}
    SELECT *, SYSUTCDATETIME() AS [now] FROM [dbo].[RomanQuotaSettings] WHERE [id] = @lockedSettings;
  `;
  if (!row) throw new Error("Roman quota settings are missing.");
  return row;
}

function sessionsLastHour(tx: Prisma.TransactionClient, now: Date) {
  return tx.romanSession.count({
    where: { startedAt: { gt: new Date(now.getTime() - hourMs), lte: now } },
  });
}

async function assertSessionCapacity(tx: Prisma.TransactionClient, shop: string, capacity: number, now: Date) {
  if (capacity === 0) throw new QuotaError("hourly_sessions");
  const counts = await tx.$queryRaw<{ shop: string; admitted: number }[]>`
    SELECT profile.[shop], COUNT(*) AS [admitted]
    FROM [dbo].[RomanSession] session
    JOIN [dbo].[RomanProfile] profile ON profile.[id] = session.[profileId]
    WHERE session.[startedAt] > ${new Date(now.getTime() - hourMs)} AND session.[startedAt] <= ${now}
    GROUP BY profile.[shop]
  `;
  if (!await hasStorefrontCapacity(tx, shop, capacity, new Map(counts.map(({ shop, admitted }) => [shop, admitted]))))
    throw new QuotaError("hourly_sessions");
}

export async function readQuotaDashboard(now = new Date()) {
  return prisma.$transaction(async (tx) => {
    const [row, count, spend] = await Promise.all([
      settingsRow(tx), sessionsLastHour(tx, now), readQuotaSpend(tx, { now }),
    ]);
    return {
      settings: settingsDto(row), sessionsLastHour: count,
      spendLast24HoursUsd: spend.rollingUsd, reservedLast24HoursUsd: spend.rollingReservedUsd,
      unpricedLast24Hours: spend.rollingUnpriced,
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

async function resolveRomanProfile(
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

export type AdvisorSpendContext = {
  sessionId: string;
  sessionUsd: number;
  sessionSpendReadAt: number;
};

async function admitProfile(
  tx: Prisma.TransactionClient, profileId: string, at?: Date, activity: "newWork" | "reservedVoice" = "newWork",
  text?: TextSpendSnapshot,
): Promise<AdvisorSpendContext & { admittedAt: Date }> {
  // Serialize rollover and idle-clock changes per browser. Unrelated shoppers
  // share a lock only when they compete for a new global admission.
  const [profile] = await tx.$queryRaw<{ shop: string; now: Date }[]>`
    DECLARE @lockedProfile NVARCHAR(36);
    SELECT @lockedProfile = [id] FROM [dbo].[RomanProfile] WITH (UPDLOCK, ROWLOCK)
    WHERE [id] = ${profileId};
    SELECT [shop], SYSUTCDATETIME() AS [now] FROM [dbo].[RomanProfile] WHERE [id] = @lockedProfile;
  `;
  if (!profile) throw new Error("Roman session profile does not exist.");
  let now = at ?? profile.now;
  const current = await latestSession(tx, profileId);
  const sessionSpendReadAt = performance.now();
  if (current && now.getTime() - current.lastActivityAt.getTime() < idleMs) {
    let sessionUsd: number;
    if (text) {
      sessionUsd = await readSessionExposureUsd(tx, current.id, Prisma.sql`SYSUTCDATETIME()`);
      assertTextSpendAdmission(text, sessionUsd);
    } else {
      const [row, spend] = await Promise.all([
        settingsRow(tx), readQuotaSpend(tx, { now, sessionId: current.id }),
      ]);
      // Live voice already holds the maximum charge up front. Its confirmed
      // captions refresh the visit without denying spend it has already reserved.
      const newWork = activity === "newWork";
      sessionUsd = spend.sessionUsd + (newWork ? spend.sessionReservedUsd : 0);
      checkSpend(settingsDto(row), spend.rollingUsd + (newWork ? spend.rollingReservedUsd : 0), sessionUsd);
    }
    if (now > current.lastActivityAt)
      await tx.romanSession.update({ where: { id: current.id }, data: { lastActivityAt: now } });
    return { sessionId: current.id, admittedAt: now, sessionUsd, sessionSpendReadAt };
  }

  // Hold the singleton row until both this reservation and the caller's new
  // work commit. RCSI readers can still check limits in already active sessions.
  const row = await lockQuotaSettings(tx);
  now = at ?? row.now;
  const settings = settingsDto(row);
  await assertSessionCapacity(tx, profile.shop, settings.sessionsPerHour, now);
  const spend = await readQuotaSpend(tx, { now });
  const exposureUsd = spend.rollingUsd + spend.rollingReservedUsd;
  checkSpend(settings, exposureUsd, 0);
  if (reachedSpend(exposureUsd, settings.softSpendUsd)) throw new QuotaError("soft_spend");
  const session = await tx.romanSession.create({
    data: { id: randomUUID(), profileId, startedAt: now, lastActivityAt: now }, select: { id: true },
  });
  return { sessionId: session.id, admittedAt: now, sessionUsd: 0, sessionSpendReadAt };
}

export async function admitRomanSession(
  tx: Prisma.TransactionClient, shop: string, origin: string, sessionToken: string, now?: Date,
) {
  const profileId = await resolveRomanProfile(tx, shop, origin, sessionToken);
  const { sessionId } = await admitProfile(tx, profileId, now);
  return { profileId, sessionId };
}

/** Recheck eligibility ahead of expensive intake without extending a browser visit.
 * The final admission transaction still owns the decision to accept work. */
export async function checkTurnAdmission(conversationId: string, now = new Date()) {
  const chat = await prisma.conversation.findUniqueOrThrow({
    where: { id: conversationId }, select: { romanProfileId: true, shop: true },
  });
  if (!chat.romanProfileId) throw new UnlinkedShopperError();
  const current = await latestSession(prisma, chat.romanProfileId);
  const active = current && now.getTime() - current.lastActivityAt.getTime() < idleMs ? current : null;
  const [row, spend] = await Promise.all([
    settingsRow(prisma), readQuotaSpend(prisma, { now, sessionId: active?.id }),
  ]);
  const settings = settingsDto(row);
  const global = spend.rollingUsd + spend.rollingReservedUsd;
  checkSpend(settings, global, spend.sessionUsd + spend.sessionReservedUsd);
  if (active) return;
  if (reachedSpend(global, settings.softSpendUsd)) throw new QuotaError("soft_spend");
  await assertSessionCapacity(prisma, chat.shop, settings.sessionsPerHour, now);
}

/** Called in the same transaction as new customer work, after idempotency checks. */
export async function assertTurnQuota(
  tx: Prisma.TransactionClient, conversationId: string, now?: Date, activity: "newWork" | "reservedVoice" = "newWork",
) {
  const chat = await tx.conversation.findUniqueOrThrow({
    where: { id: conversationId },
    select: { romanProfileId: true },
  });
  if (!chat.romanProfileId) throw new UnlinkedShopperError();
  const { admittedAt } = await admitProfile(tx, chat.romanProfileId, now, activity);
  return admittedAt;
}

/** Text reuses the already authenticated, claimed head and binds the initiating visit once. */
export function admitAdvisorTurn(
  tx: Prisma.TransactionClient, profileId: string | null, snapshot: TextSpendSnapshot | null,
) {
  if (!profileId) throw new UnlinkedShopperError();
  if (!snapshot) throw new ServiceUnavailableError();
  return admitProfile(tx, profileId, undefined, "newWork", snapshot);
}

export function enforceTurnQuota(conversationId: string, now?: Date) {
  return prisma.$transaction(async tx => {
    await assertTurnQuota(tx, conversationId, now, "reservedVoice");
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
