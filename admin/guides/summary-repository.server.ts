import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../db.server";

export interface GuideSummaryRecord {
  sha256: string;
  formatVersion: number;
  summaryJson: string;
  model: string;
  summarizedAt: Date;
}

export interface GuideRevision {
  url: string;
  sha256: string;
  verifiedAt: Date;
  lastModified: Date | null;
  etag: string | null;
}

interface GuideSummaryClaim {
  sha256: string;
  formatVersion: number;
  token: string;
}

/** Serves recently verified byte revisions and their completed summaries. */
export async function lookupGuideSummaries(
  urls: readonly string[],
  formatVersion: number,
  verifiedSince: Date,
): Promise<Map<string, GuideSummaryRecord & { verifiedAt: Date }>> {
  if (!urls.length) return new Map();
  const rows = await prisma.$queryRaw<
    (GuideSummaryRecord & { url: string; verifiedAt: Date })[]
  >(Prisma.sql`
    SELECT source."url", source."verifiedAt", summary."sha256",
      summary."formatVersion", summary."summaryJson", summary."model",
      summary."summarizedAt"
    FROM "GuidePdfSource" source JOIN "GuidePdfSummary" summary
      ON summary."sha256" = source."sha256"
    WHERE source."url" IN (${Prisma.join(urls)})
      AND source."verifiedAt" >= ${verifiedSince}
      AND summary."formatVersion" = ${formatVersion}
      AND summary."summaryJson" IS NOT NULL
      AND summary."model" IS NOT NULL
      AND summary."summarizedAt" IS NOT NULL
  `);
  return new Map(rows.map(({ url, ...summary }) => [url, summary]));
}

export async function getGuideSummary(
  sha256: string,
  formatVersion: number,
): Promise<GuideSummaryRecord | undefined> {
  const row = await prisma.guidePdfSummary.findUnique({
    where: { sha256_formatVersion: { sha256, formatVersion } },
    select: {
      sha256: true,
      formatVersion: true,
      summaryJson: true,
      model: true,
      summarizedAt: true,
    },
  });
  if (!row?.summaryJson || !row.model || !row.summarizedAt) return;
  return {
    sha256: row.sha256,
    formatVersion: row.formatVersion,
    summaryJson: row.summaryJson,
    model: row.model,
    summarizedAt: row.summarizedAt,
  };
}

/** Called after the downloader verifies the URL and PDF bytes. */
export async function recordGuideRevision({
  url, sha256, verifiedAt, lastModified, etag,
}: GuideRevision): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO "GuidePdfSource" ("url", "sha256", "verifiedAt", "lastModified", "etag")
      VALUES (${url}, ${sha256}, ${verifiedAt}, ${lastModified}, ${etag})
    ON CONFLICT ("url") DO UPDATE SET
      "sha256" = excluded."sha256", "verifiedAt" = excluded."verifiedAt",
      "lastModified" = excluded."lastModified", "etag" = excluded."etag"
    WHERE "GuidePdfSource"."verifiedAt" < excluded."verifiedAt"
  `;
}

/** A failed refresh cannot revoke successful verification that began later. */
export async function forgetGuideRevision(url: string, verifiedBefore: Date): Promise<void> {
  await prisma.guidePdfSource.deleteMany({
    where: { url, verifiedAt: { lte: verifiedBefore } },
  });
}

/** Claims new or expired work atomically without claiming a completed row. */
export async function claimGuideSummary(
  sha256: string,
  formatVersion: number,
  leaseMs = 90_000,
): Promise<GuideSummaryClaim | undefined> {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 120_000)
    throw new Error("Invalid guide summary lease.");
  const token = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + leaseMs);
  const count = await prisma.$executeRaw`
    INSERT INTO "GuidePdfSummary" ("sha256", "formatVersion", "leaseToken", "leaseExpiresAt")
      VALUES (${sha256}, ${formatVersion}, ${token}, ${expiresAt})
    ON CONFLICT ("sha256", "formatVersion") DO UPDATE SET
      "leaseToken" = excluded."leaseToken", "leaseExpiresAt" = excluded."leaseExpiresAt"
    WHERE "GuidePdfSummary"."summaryJson" IS NULL
      AND ("GuidePdfSummary"."leaseExpiresAt" IS NULL OR "GuidePdfSummary"."leaseExpiresAt" <= ${now})
  `;
  if (count === 1) return { sha256, formatVersion, token };
}

export async function completeGuideSummary(
  { sha256, formatVersion, token }: GuideSummaryClaim,
  { summaryJson, model }: { summaryJson: string; model: string },
): Promise<boolean> {
  if (
    !summaryJson.trim() || Buffer.byteLength(summaryJson, "utf8") > 32 * 1024 ||
    !/^[a-zA-Z0-9._:-]{1,100}$/.test(model)
  )
    throw new Error("Invalid guide summary record.");
  const updated = await prisma.guidePdfSummary.updateMany({
    where: { sha256, formatVersion, leaseToken: token, summaryJson: null },
    data: {
      summaryJson, model, summarizedAt: new Date(), leaseToken: null, leaseExpiresAt: null,
    },
  });
  return updated.count === 1;
}

export async function releaseGuideSummary(
  { sha256, formatVersion, token }: GuideSummaryClaim,
): Promise<void> {
  await prisma.guidePdfSummary.deleteMany({
    where: { sha256, formatVersion, leaseToken: token, summaryJson: null },
  });
}
