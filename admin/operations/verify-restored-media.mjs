import { createHash } from "node:crypto";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";
import { downloadMediaBlob, ensurePrivateMediaContainer, isMediaKey } from "../visualizations/blob-client.server.mjs";
import { retainedPreviewWhere } from "../visualizations/retained-preview.server.mjs";

async function* rows(table, query) {
  let lastId;
  for (;;) {
    const page = await table.findMany({
      ...query,
      where: lastId ? { AND: [query.where, { id: { gt: lastId } }] } : query.where,
      take: 200,
      orderBy: { id: "asc" },
    });
    yield* page;
    if (page.length < 200) return;
    lastId = page.at(-1).id;
  }
}

/** Run with all writers disconnected from the restored pair. Reads one JPEG at a time. */
export async function verifyRestoredMedia(db, container) {
  const report = {
    uploads: 0, keptOriginals: 0, previews: 0, verifiedBlobs: 0,
    sha256Verified: 0, blobMd5Verified: 0, issues: {}, samples: [],
  };
  const expected = new Map();
  const issue = (reason, reference) => {
    report.issues[reason] = (report.issues[reason] ?? 0) + 1;
    if (report.samples.length < 20) {
      const fingerprint = createHash("sha256").update(String(reference)).digest("hex").slice(0, 16);
      report.samples.push({ reason, fingerprint });
    }
  };
  const expect = (key, bytes, sha256, id) => {
    if (!isMediaKey(key)) return issue("invalidSqlKey", id);
    if (expected.has(key)) return issue("duplicateSqlKey", key);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) issue("invalidSqlLength", key);
    expected.set(key, { bytes, sha256 });
  };
  for await (const photo of rows(db.windowPhoto, {
    where: { OR: [{ deletedAt: null, uploadStatus: "ready" }, { jobs: { some: retainedPreviewWhere } }] },
    select: { id: true, assetKey: true, bytes: true, sha256: true, deletedAt: true, uploadStatus: true },
  })) {
    if (photo.deletedAt) report.keptOriginals++;
    else report.uploads++;
    if (photo.uploadStatus !== "ready" || !/^[a-f0-9]{64}$/.test(photo.sha256)) issue("invalidOriginalMetadata", photo.id);
    expect(photo.assetKey, photo.bytes, photo.sha256, photo.id);
  }
  for await (const job of rows(db.visualizationJob, {
    where: { OR: [retainedPreviewWhere, { deletedAt: null, status: "completed" }] },
    select: {
      id: true, status: true, ownerId: true, sourceAssetKey: true, resultKey: true, resultBytes: true,
      window: { select: { ownerId: true, assetKey: true } },
    },
  })) {
    if (job.ownerId !== job.window.ownerId || job.sourceAssetKey !== job.window.assetKey || !expected.has(job.sourceAssetKey)) {
      issue("brokenSourceReference", job.id);
    }
    if (job.status === "completed") {
      report.previews++;
      expect(job.resultKey, job.resultBytes, null, job.id);
    }
  }
  for await (const blob of container.listBlobsFlat()) {
    const entry = expected.get(blob.name);
    if (!entry) {
      issue("unexpectedBlob", blob.name);
      continue;
    }
    expected.delete(blob.name);
    if (blob.properties.contentLength !== entry.bytes) {
      issue("lengthMismatch", blob.name);
      continue;
    }
    const bytes = await downloadMediaBlob(container.getBlobClient(blob.name));
    if (bytes.length !== entry.bytes) {
      issue("lengthMismatch", blob.name);
      continue;
    }
    if (entry.sha256) {
      if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
        issue("sha256Mismatch", blob.name);
        continue;
      }
      report.sha256Verified++;
    }
    if (blob.properties.contentMD5) {
      if (!createHash("md5").update(bytes).digest().equals(blob.properties.contentMD5)) {
        issue("blobMd5Mismatch", blob.name);
        continue;
      }
      report.blobMd5Verified++;
    }
    report.verifiedBlobs++;
  }
  for (const key of expected.keys()) issue("missingBlob", key);
  return report;
}

async function main() {
  const env = process.env;
  const database = env.ROMAN_RESTORE_DATABASE_NAME;
  const url = env.ROMAN_RESTORE_DATABASE_URL;
  const name = env.ROMAN_RESTORE_BLOB_CONTAINER;
  if (!database || !url || !name || !env.ROMAN_RESTORE_BLOB_SERVICE_URL && !env.ROMAN_RESTORE_BLOB_CONNECTION_STRING) {
    throw new Error("Restore settings required");
  }
  if (url === env.DATABASE_URL || name === (env.ROMAN_BLOB_CONTAINER || "roman-media") || name === "roman-media") {
    throw new Error("Use dedicated restore targets");
  }
  const db = new PrismaClient({ datasourceUrl: url });
  try {
    const [actual] = await db.$queryRaw`SELECT DB_NAME() AS [name]`;
    if (actual?.name !== database) throw new Error("Unexpected restore database");
    const container = await ensurePrivateMediaContainer({ env: {
      ROMAN_BLOB_CONTAINER: name,
      ROMAN_BLOB_CONNECTION_STRING: env.ROMAN_RESTORE_BLOB_CONNECTION_STRING,
      ROMAN_BLOB_SERVICE_URL: env.ROMAN_RESTORE_BLOB_SERVICE_URL,
      AZURE_CLIENT_ID: env.ROMAN_RESTORE_AZURE_CLIENT_ID,
    } });
    const report = await verifyRestoredMedia(db, container);
    console.log(JSON.stringify(report, null, 2));
    if (Object.keys(report.issues).length) process.exitCode = 1;
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Restore verification incomplete. Check the explicit restore targets, private container, read permissions, database schema and JPEG integrity.");
    process.exitCode = 2;
  });
}
