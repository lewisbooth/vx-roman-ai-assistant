import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../db.server";
import { lockSqlResource } from "../sql-lock.server";

export type ApiAvailability = "healthy" | "fallback" | "outage";
type IncidentKind = Exclude<ApiAvailability, "healthy">;

export interface ApiErrorRange {
  from: string;
  to: string;
}

export interface ApiErrorReport extends ApiErrorRange {
  generatedAt: string;
  current: { state: ApiAvailability; since: string | null };
  days: { day: string; fallback: number; outage: number }[];
  totals: { fallback: number; outage: number };
  incidents: {
    id: string;
    kind: IncidentKind;
    startedAt: string;
    endedAt: string | null;
  }[];
  hasMoreIncidents: boolean;
}

const dayMs = 86_400_000;
const maxDays = 366;

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseDay(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || utcDay(date) !== value ? null : date;
}

function incidentKind(value: string): IncidentKind {
  if (value === "fallback" || value === "outage") return value;
  throw new Error("Invalid stored API incident kind.");
}

export function readApiErrorRange(
  params: URLSearchParams,
  now = new Date(),
): ApiErrorRange {
  const today = utcDay(now);
  const defaultFrom = utcDay(new Date(parseDay(today)!.getTime() - 29 * dayMs));
  const fromValues = params.getAll("from");
  const toValues = params.getAll("to");
  if (fromValues.length > 1 || toValues.length > 1)
    throw new RangeError("Use one date for each API Errors range boundary.");
  const from = fromValues[0] ?? defaultFrom;
  const to = toValues[0] ?? today;
  const start = parseDay(from);
  const end = parseDay(to);
  if (!start || !end || end < start || end.getTime() - start.getTime() >= maxDays * dayMs)
    throw new RangeError("Choose a valid UTC date range of up to 366 days.");
  return { from, to };
}

type OpenIncident = { id: string; kind: string; startedAt: Date };

async function writeTransition(
  transaction: Prisma.TransactionClient,
  open: OpenIncident | null,
  state: ApiAvailability,
  databaseTime: Date,
) {
  const at = new Date(Math.max(databaseTime.getTime(), open?.startedAt.getTime() ?? 0));
  if (open)
    await transaction.apiIncident.update({
      where: { id: open.id },
      data: { endedAt: at, probeAfter: null, probeToken: null },
    });
  if (state !== "healthy")
    await transaction.apiIncident.create({
      data: {
        id: randomUUID(),
        kind: state,
        startedAt: at,
        startedDayUtc: utcDay(at),
        probeAfter: new Date(at.getTime() + 1_000),
      },
    });
}

async function databaseNow(transaction: Prisma.TransactionClient) {
  const [row] = await transaction.$queryRaw<{ at: Date }[]>`SELECT SYSUTCDATETIME() AS [at]`;
  return row.at;
}

export async function setApiAvailability(
  state: ApiAvailability,
  expected?: ApiAvailability,
): Promise<ApiAvailability> {
  if (state !== "healthy" && state !== "fallback" && state !== "outage")
    throw new RangeError("Invalid API availability state.");
  return prisma.$transaction(async (transaction) => {
    await lockSqlResource(transaction, "RomanApiAvailability");
    const open = await transaction.apiIncident.findFirst({
      where: { endedAt: null },
      select: { id: true, kind: true, startedAt: true },
    });
    const current = open ? incidentKind(open.kind) : "healthy";
    if (state === current || (expected !== undefined && current !== expected)) return current;
    await writeTransition(transaction, open, state, await databaseNow(transaction));
    return state;
  });
}

interface ProbeClaim {
  id: string;
  token: string;
  kind: IncidentKind;
}

/** One timed claim across hosts, with enough time for two consecutive 10s requests. */
export async function claimApiProbe(): Promise<ProbeClaim | null> {
  const token = randomUUID();
  const [open] = await prisma.$queryRaw<{ id: string; kind: string }[]>`
    UPDATE [ApiIncident]
    SET [probeToken] = ${token}, [probeAfter] = DATEADD(second, 30, SYSUTCDATETIME())
    OUTPUT INSERTED.[id], INSERTED.[kind]
    WHERE [endedAt] IS NULL AND ([probeAfter] IS NULL OR [probeAfter] <= SYSUTCDATETIME())`;
  return open ? { id: open.id, token, kind: incidentKind(open.kind) } : null;
}

export async function finishApiProbe(claim: ProbeClaim, recovery: "healthy" | "fallback" | null) {
  return prisma.$transaction(async (transaction) => {
    await lockSqlResource(transaction, "RomanApiAvailability");
    // A new owner may claim an expired lease independently of the transition lock.
    // Take the row's update lock before reading its owner or checking the deadline.
    const [open] = await transaction.$queryRaw<(OpenIncident & {
      probeToken: string | null; probeAfter: Date | null; probeFailures: number;
    })[]>`
      SELECT [id], [kind], [startedAt], [probeToken], [probeAfter], [probeFailures]
      FROM [ApiIncident] WITH (UPDLOCK) WHERE [endedAt] IS NULL`;
    const state: ApiAvailability = open ? incidentKind(open.kind) : "healthy";
    const now = await databaseNow(transaction);
    if (!open || open.id !== claim.id || open.probeToken !== claim.token ||
        !open.probeAfter || open.probeAfter <= now)
      return { state, delayMs: 1_000 };
    if (recovery && recovery !== state) {
      await writeTransition(transaction, open, recovery, now);
      return { state: recovery, delayMs: 1_000 };
    }
    const failures = Math.min(5, open.probeFailures + 1);
    const delayMs = Math.min(30_000, 1_000 * 2 ** failures);
    await transaction.apiIncident.update({
      where: { id: open.id },
      data: {
        probeFailures: failures, probeToken: null,
        probeAfter: new Date(now.getTime() + delayMs),
      },
    });
    return { state, delayMs };
  });
}

export async function getApiAvailability(): Promise<ApiAvailability> {
  const open = await prisma.apiIncident.findFirst({
    where: { endedAt: null },
    select: { kind: true },
  });
  return open ? incidentKind(open.kind) : "healthy";
}

export async function getApiErrorReport({
  from,
  to,
}: ApiErrorRange): Promise<ApiErrorReport> {
  // Validate again so internal callers cannot accidentally request an unbounded report.
  const range = readApiErrorRange(new URLSearchParams({ from, to }));
  const [open, groups, rows] = await Promise.all([
    prisma.apiIncident.findFirst({
      where: { endedAt: null },
      select: { kind: true, startedAt: true },
    }),
    prisma.apiIncident.groupBy({
      by: ["startedDayUtc", "kind"],
      where: { startedDayUtc: { gte: range.from, lte: range.to } },
      _count: { _all: true },
    }),
    prisma.apiIncident.findMany({
      where: { startedDayUtc: { gte: range.from, lte: range.to } },
      select: { id: true, kind: true, startedAt: true, endedAt: true },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      take: 51,
    }),
  ]);
  const counts = new Map<string, { fallback: number; outage: number }>();
  for (const group of groups) {
    const kind = incidentKind(group.kind);
    const current = counts.get(group.startedDayUtc) ?? { fallback: 0, outage: 0 };
    current[kind] = group._count._all;
    counts.set(group.startedDayUtc, current);
  }
  const days: ApiErrorReport["days"] = [];
  const start = parseDay(range.from)!;
  const end = parseDay(range.to)!;
  for (let time = start.getTime(); time <= end.getTime(); time += dayMs) {
    const day = utcDay(new Date(time));
    days.push({ day, ...(counts.get(day) ?? { fallback: 0, outage: 0 }) });
  }
  return {
    ...range,
    generatedAt: new Date().toISOString(),
    current: open
      ? { state: incidentKind(open.kind), since: open.startedAt.toISOString() }
      : { state: "healthy", since: null },
    days,
    totals: days.reduce(
      (sum, day) => ({
        fallback: sum.fallback + day.fallback,
        outage: sum.outage + day.outage,
      }),
      { fallback: 0, outage: 0 },
    ),
    incidents: rows.slice(0, 50).map((row) => ({
      id: row.id,
      kind: incidentKind(row.kind),
      startedAt: row.startedAt.toISOString(),
      endedAt: row.endedAt?.toISOString() ?? null,
    })),
    hasMoreIncidents: rows.length > 50,
  };
}
