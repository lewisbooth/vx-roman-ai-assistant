import { performance } from "node:perf_hooks";
import { Prisma } from "@prisma/client";
import { QuotaError, ServiceUnavailableError } from "../conversations/errors.server";
import prisma from "../db.server";
import { quotaSpendSql, rollingSpendMs } from "./spend.server";

const refreshMs = 1_500;
const maxSnapshotAgeMs = 5_000;
// Per process, in-flight estimates plus charges not yet in a shared snapshot.
const maxOutstandingUsd = 100;
const maxTrackedReplies = 4_096;

type TextSpendTotals = {
  rollingUsd: number;
  hardSpendUsd: number;
  sessionSpendUsd: number;
};
export type TextSpendSnapshot = Readonly<TextSpendTotals & { sampledAt: number }>;

type TextSpendClaim = {
  id: string;
  sessionId: string;
  sessionUsd: number;
  sessionSpendReadAt: number;
};
type Exposure = {
  sessionId: string;
  sessionSpendReadAt: number;
  usd: number;
  committedAt?: number;
  unconfirmedAt?: number;
};

function usd(value: number) {
  if (!Number.isFinite(value) || value < 0)
    throw new Error("Invalid Roman text spend estimate.");
  return Number(value.toFixed(9));
}

async function readTextSpendTotals(): Promise<TextSpendTotals> {
  const spend = quotaSpendSql(Prisma.sql`@sampleUtc`, Prisma.sql`1 = 0`);
  const [row] = await prisma.$queryRaw<{
    hardSpendUsd: Prisma.Decimal;
    sessionSpendUsd: Prisma.Decimal;
    chargedUsd: Prisma.Decimal | null;
    reservedUsd: Prisma.Decimal | null;
  }[]>`
    DECLARE @sampleUtc DATETIME2 = SYSUTCDATETIME();
    SELECT quota.[hardSpendUsd], quota.[sessionSpendUsd], spend.[chargedUsd], spend.[reservedUsd]
    FROM [dbo].[RomanQuotaSettings] AS quota
    CROSS JOIN (${spend}) AS spend
    WHERE quota.[id] = 1 AND spend.[quotaScope] = N'rolling';
  `;
  if (!row) throw new Error("Roman quota settings are missing.");
  return {
    hardSpendUsd: Number(row.hardSpendUsd),
    sessionSpendUsd: Number(row.sessionSpendUsd),
    rollingUsd: Number(row.chargedUsd ?? 0) + Number(row.reservedUsd ?? 0),
  };
}

/** Meter text replies locally between unlocked snapshots of the one shared SQL ledger. */
export function createTextSpendMeter(
  read: () => Promise<TextSpendTotals>,
  clock = () => performance.now(),
) {
  let snapshot: TextSpendSnapshot | undefined;
  let refreshing: Promise<void> | undefined;
  const exposure = new Map<string, Exposure>();

  function isReflected(entry: Exposure, sampledAt: number) {
    return entry.committedAt !== undefined && entry.committedAt < sampledAt;
  }

  function prune(sampledAt: number) {
    // Keep recently settled entries for overlapping claims whose session cost
    // was read before those commits, even after global spend reflects them.
    const oldest = new Map<string, number>();
    const now = clock();
    for (const entry of exposure.values()) {
      if (entry.committedAt === undefined && entry.unconfirmedAt === undefined)
        oldest.set(entry.sessionId, Math.min(oldest.get(entry.sessionId) ?? Infinity, entry.sessionSpendReadAt));
    }
    for (const [id, entry] of exposure) {
      const committedAt = entry.committedAt;
      if ((entry.unconfirmedAt !== undefined && now - entry.unconfirmedAt >= rollingSpendMs) ||
          (committedAt !== undefined && committedAt < sampledAt && committedAt < now - maxSnapshotAgeMs &&
            committedAt < (oldest.get(entry.sessionId) ?? Infinity)))
        exposure.delete(id);
    }
  }

  function refresh() {
    if (refreshing) return refreshing;
    // Only reconcile commits acknowledged before this read even started.
    const sampledAt = clock();
    refreshing = read().then((row) => {
      snapshot = {
        rollingUsd: usd(row.rollingUsd),
        hardSpendUsd: usd(row.hardSpendUsd),
        sessionSpendUsd: usd(row.sessionSpendUsd),
        sampledAt,
      };
      prune(sampledAt);
    }).finally(() => { refreshing = undefined; });
    return refreshing;
  }

  function assertFresh(sample: TextSpendSnapshot | undefined): asserts sample is TextSpendSnapshot {
    if (!sample || clock() - sample.sampledAt >= maxSnapshotAgeMs)
      throw new ServiceUnavailableError();
  }

  async function getSnapshot() {
    // Claim callers run this before taking a transaction. Recover from a
    // delayed timer with a single shared read; dispatch never waits on it.
    if (!snapshot || clock() - snapshot.sampledAt >= maxSnapshotAgeMs) {
      try {
        await refresh();
      } catch {
        throw new ServiceUnavailableError();
      }
    }
    assertFresh(snapshot);
    return snapshot;
  }

  function outstanding(sample: TextSpendSnapshot, excludedId?: string, claim?: TextSpendClaim) {
    let global = 0;
    let session = 0;
    for (const [id, entry] of exposure) {
      if (id === excludedId) continue;
      if (!isReflected(entry, sample.sampledAt)) global += entry.usd;
      if (claim && entry.sessionId === claim.sessionId &&
          (entry.committedAt === undefined || entry.committedAt >= claim.sessionSpendReadAt))
        session += entry.usd;
    }
    return { global, session };
  }

  function assertAdmission(sample: TextSpendSnapshot, sessionUsd: number) {
    assertFresh(sample);
    if (usd(sample.rollingUsd + outstanding(sample).global) >= sample.hardSpendUsd)
      throw new QuotaError("hard_spend");
    if (usd(sessionUsd) >= sample.sessionSpendUsd)
      throw new QuotaError("session_spend");
  }

  function createGuard(claim: TextSpendClaim) {
    const self: Exposure = { sessionId: claim.sessionId, sessionSpendReadAt: claim.sessionSpendReadAt, usd: 0 };
    let closed = false;
    function finish(amount: number, committed: boolean) {
      if (closed) return;
      closed = true;
      self.usd = usd(amount);
      if (!self.usd) {
        if (exposure.get(claim.id) === self) exposure.delete(claim.id);
        return;
      }
      if (committed) self.committedAt = clock();
      else self.unconfirmedAt = clock();
      exposure.set(claim.id, self);
    }
    return {
      check(projectedUsd: number) {
        if (closed) throw new Error("The Roman text spend guard has closed.");
        const projected = usd(projectedUsd);
        assertFresh(snapshot);
        const previous = exposure.get(claim.id);
        if (previous && previous !== self) throw new Error("The Roman text spend guard already exists.");
        const local = outstanding(snapshot, claim.id, claim);
        if (snapshot.hardSpendUsd === 0 || usd(snapshot.rollingUsd + local.global + projected) > snapshot.hardSpendUsd)
          throw new QuotaError("hard_spend");
        if (snapshot.sessionSpendUsd === 0 || usd(claim.sessionUsd + local.session + projected) > snapshot.sessionSpendUsd)
          throw new QuotaError("session_spend");
        if (usd(local.global + projected) > maxOutstandingUsd || (!previous && exposure.size >= maxTrackedReplies))
          throw new ServiceUnavailableError();
        self.usd = projected;
        if (projected) exposure.set(claim.id, self);
        else exposure.delete(claim.id);
      },
      committed(amount: number) { finish(amount, true); },
      unconfirmed(amount: number) { finish(amount, false); },
    };
  }

  return { refresh, getSnapshot, assertAdmission, createGuard };
}

const meter = createTextSpendMeter(readTextSpendTotals);
export const getTextSpendSnapshot = meter.getSnapshot;
export const assertTextSpendAdmission = meter.assertAdmission;
export const createTextSpendGuard = meter.createGuard;

let started: Promise<void> | undefined;
export function startTextSpendSnapshots() {
  return started ??= meter.getSnapshot().then(() => {
    let refreshFailed = false;
    setInterval(() => {
      void meter.refresh().then(() => { refreshFailed = false; }).catch(() => {
        if (!refreshFailed) console.warn("[Roman] Could not refresh the shared text spend snapshot.");
        refreshFailed = true;
      });
    }, refreshMs).unref();
  });
}
