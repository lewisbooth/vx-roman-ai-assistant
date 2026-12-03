import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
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

function guideUrlKey(url: string): string {
  return createHash("sha256").update(url, "utf8").digest("hex");
}

/** Serves recently verified byte revisions and their completed summaries. */
export async function lookupGuideSummaries(
  urls: readonly string[],
  formatVersion: number,
  verifiedSince: Date,
): Promise<Map<string, GuideSummaryRecord & { verifiedAt: Date }>> {
  if (!urls.length) return new Map();
  const requested = new Map(urls.map((url) => [guideUrlKey(url), url]));
  const rows = await prisma.$queryRaw<
    (GuideSummaryRecord & { urlKey: string; url: string; verifiedAt: Date })[]
  >(Prisma.sql`
    SELECT source.[urlKey], source.[url], source.[verifiedAt], summary.[sha256],
      summary.[formatVersion], summary.[summaryJson], summary.[model],
      summary.[summarizedAt]
    FROM [GuidePdfSource] AS source JOIN [GuidePdfSummary] AS summary
      ON summary.[sha256] = source.[sha256]
    WHERE source.[urlKey] IN (${Prisma.join([...requested.keys()])})
      AND source.[verifiedAt] >= ${verifiedSince}
      AND summary.[formatVersion] = ${formatVersion}
      AND summary.[summaryJson] IS NOT NULL
      AND summary.[model] IS NOT NULL
      AND summary.[summarizedAt] IS NOT NULL
  `);
  const summaries = new Map<string, GuideSummaryRecord & { verifiedAt: Date }>();
  for (const { urlKey, url, ...summary } of rows) {
    if (requested.get(urlKey) === url) summaries.set(url, summary);
  }
  return summaries;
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
  // The SQL Server connector sends an untyped raw null as int. A missing HTTP
  // timestamp needs a typed datetime2 NULL before entering the merge source.
  const sourceLastModified = lastModified === null
    ? Prisma.sql`CAST(NULL AS datetime2)` : Prisma.sql`${lastModified}`;
  await prisma.$executeRaw`
    MERGE INTO [GuidePdfSource] WITH (HOLDLOCK) AS existing
    USING (VALUES (${guideUrlKey(url)}, ${url}, ${sha256}, ${verifiedAt}, ${sourceLastModified}, ${etag}))
      AS revision ([urlKey], [url], [sha256], [verifiedAt], [lastModified], [etag])
    ON existing.[urlKey] = revision.[urlKey]
    WHEN MATCHED AND existing.[url] = revision.[url] AND existing.[verifiedAt] < revision.[verifiedAt]
      THEN UPDATE SET [sha256] = revision.[sha256], [verifiedAt] = revision.[verifiedAt],
        [lastModified] = revision.[lastModified], [etag] = revision.[etag]
    WHEN NOT MATCHED THEN INSERT ([urlKey], [url], [sha256], [verifiedAt], [lastModified], [etag])
      VALUES (revision.[urlKey], revision.[url], revision.[sha256], revision.[verifiedAt], revision.[lastModified], revision.[etag]);
  `;
}

/** A failed refresh cannot revoke successful verification that began later. */
export async function forgetGuideRevision(url: string, verifiedBefore: Date): Promise<void> {
  await prisma.guidePdfSource.deleteMany({
    where: { urlKey: guideUrlKey(url), url, verifiedAt: { lte: verifiedBefore } },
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
    MERGE INTO [GuidePdfSummary] WITH (HOLDLOCK) AS existing
    USING (VALUES (${sha256}, ${formatVersion}, ${token}, ${expiresAt}))
      AS claim ([sha256], [formatVersion], [leaseToken], [leaseExpiresAt])
    ON existing.[sha256] = claim.[sha256] AND existing.[formatVersion] = claim.[formatVersion]
    WHEN MATCHED AND existing.[summaryJson] IS NULL
      AND (existing.[leaseExpiresAt] IS NULL OR existing.[leaseExpiresAt] <= ${now})
      THEN UPDATE SET [leaseToken] = claim.[leaseToken], [leaseExpiresAt] = claim.[leaseExpiresAt]
    WHEN NOT MATCHED THEN INSERT ([sha256], [formatVersion], [leaseToken], [leaseExpiresAt])
      VALUES (claim.[sha256], claim.[formatVersion], claim.[leaseToken], claim.[leaseExpiresAt]);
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
