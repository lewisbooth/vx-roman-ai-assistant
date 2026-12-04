import { performance } from "node:perf_hooks";
import { Prisma } from "@prisma/client";
import { QuotaError, ServiceUnavailableError } from "../conversations/errors.server";
import prisma from "../db.server";
import { rollingRecordedSpendSql } from "./spend.server";

const refreshMs = 1_500;
const maxSnapshotAgeMs = 5_000;

type TextSpendTotals = {
  rollingUsd: number;
  hardSpendUsd: number;
  sessionSpendUsd: number;
};
export type TextSpendSnapshot = Readonly<TextSpendTotals & { sampledAt: number }>;

function usd(value: number) {
  if (!Number.isFinite(value) || value < 0)
    throw new Error("Invalid Roman recorded spend.");
  return Number(value.toFixed(9));
}

async function readTextSpendTotals(): Promise<TextSpendTotals> {
  const spend = rollingRecordedSpendSql(Prisma.sql`@sampleUtc`);
  const [row] = await prisma.$queryRaw<{
    hardSpendUsd: Prisma.Decimal;
    sessionSpendUsd: Prisma.Decimal;
    chargedUsd: Prisma.Decimal | null;
  }[]>`
    DECLARE @sampleUtc DATETIME2 = SYSUTCDATETIME();
    SELECT quota.[hardSpendUsd], quota.[sessionSpendUsd], spend.[chargedUsd]
    FROM [dbo].[RomanQuotaSettings] AS quota
    CROSS JOIN (${spend}) AS spend
    WHERE quota.[id] = 1;
  `;
  if (!row) throw new Error("Roman quota settings are missing.");
  return {
    hardSpendUsd: Number(row.hardSpendUsd),
    sessionSpendUsd: Number(row.sessionSpendUsd),
    rollingUsd: Number(row.chargedUsd ?? 0),
  };
}

/** Read global recorded spend once per refresh, not during each advisor reply. */
export function createTextSpendSnapshotReader(
  read: () => Promise<TextSpendTotals>,
  clock = () => performance.now(),
) {
  let snapshot: TextSpendSnapshot | undefined;
  let refreshing: Promise<void> | undefined;
  function refresh() {
    if (refreshing) return refreshing;
    const sampledAt = clock();
    refreshing = read().then((row) => {
      snapshot = {
        rollingUsd: usd(row.rollingUsd),
        hardSpendUsd: usd(row.hardSpendUsd),
        sessionSpendUsd: usd(row.sessionSpendUsd),
        sampledAt,
      };
    }).finally(() => { refreshing = undefined; });
    return refreshing;
  }

  function assertFresh(sample: TextSpendSnapshot | undefined): asserts sample is TextSpendSnapshot {
    if (!sample || clock() - sample.sampledAt >= maxSnapshotAgeMs)
      throw new ServiceUnavailableError();
  }

  async function getSnapshot() {
    // Refresh outside the claim transaction with room for time spent waiting
    // for its SQL connection. A failed refresh never extends the old lease.
    if (!snapshot || clock() - snapshot.sampledAt >= maxSnapshotAgeMs - refreshMs) {
      try {
        await refresh();
      } catch {
        assertFresh(snapshot);
      }
    }
    assertFresh(snapshot);
    return snapshot;
  }

  function assertAdmission(sample: TextSpendSnapshot, sessionUsd: number) {
    assertFresh(sample);
    if (sample.rollingUsd >= sample.hardSpendUsd)
      throw new QuotaError("hard_spend");
    if (usd(sessionUsd) >= sample.sessionSpendUsd)
      throw new QuotaError("session_spend");
  }

  return { refresh, getSnapshot, assertAdmission };
}

const spend = createTextSpendSnapshotReader(readTextSpendTotals);
export const getTextSpendSnapshot = spend.getSnapshot;
export const assertTextSpendAdmission = spend.assertAdmission;

let started: Promise<void> | undefined;
export function startTextSpendSnapshots() {
  return started ??= spend.getSnapshot().then(() => {
    let refreshFailed = false;
    setInterval(() => {
      void spend.refresh().then(() => { refreshFailed = false; }).catch(() => {
        if (!refreshFailed) console.warn("[Roman] Could not refresh the shared text spend snapshot.");
        refreshFailed = true;
      });
    }, refreshMs).unref();
  });
}
