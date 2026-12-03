import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { open, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PrismaClient } from "@prisma/client";
import {
  downloadMediaBlob,
  ensurePrivateMediaContainer,
  isMediaKey,
  MAX_MEDIA_BYTES,
  MEDIA_IMPORT_MARKER,
  uploadMediaBlob,
} from "../admin/visualizations/blob-client.server.mjs";
import { getRomanDatabaseUrl, RomanSqlConfigurationError } from "./sql-connection.mjs";

const jpeg = "image/jpeg";
const requestOptions = () => ({ abortSignal: AbortSignal.timeout(20_000) });
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

class MigrationError extends Error {}

async function sourceReferences(db) {
  const live = { deletedAt: null };
  const [photos, jobs] = await Promise.all([
    db.windowPhoto.findMany({
      where: { OR: [
        { ...live, uploadStatus: { in: ["ready", "saving"] } },
        { jobs: { some: live } },
      ] },
      select: {
        id: true, ownerId: true, assetKey: true, bytes: true, sha256: true,
        uploadStatus: true, deletedAt: true,
      },
    }),
    db.visualizationJob.findMany({
      where: live,
      select: {
        windowId: true, ownerId: true, sourceAssetKey: true, status: true,
        resultKey: true, resultBytes: true,
      },
    }),
  ]);

  const refs = new Map();
  function register(key, bytes, sha256, required) {
    if (!isMediaKey(key) || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_MEDIA_BYTES ||
        (sha256 !== null && !/^[0-9a-f]{64}$/u.test(sha256))) {
      throw new MigrationError("Retained media has invalid SQL metadata.");
    }
    if (refs.has(key)) throw new MigrationError("Two retained media records use the same storage key.");
    refs.set(key, { bytes, sha256, required });
  }

  const sources = new Map(photos.map((photo) => [photo.id, photo]));
  const retained = new Set();
  for (const job of jobs) {
    // The Before route uses every non-deleted job's source, even when the
    // corresponding upload is no longer independently visible in Gallery.
    const photo = sources.get(job.windowId);
    if (!photo || photo.ownerId !== job.ownerId || photo.assetKey !== job.sourceAssetKey ||
        photo.uploadStatus !== "ready") {
      throw new MigrationError("A retained visualization has no matching ready source photo.");
    }
    retained.add(photo.id);
    if (job.status === "completed" || (job.status === "saving" && job.resultKey !== null)) {
      register(job.resultKey, job.resultBytes, null, job.status === "completed");
    }
  }

  for (const photo of photos) {
    register(photo.assetKey, photo.bytes, photo.sha256, photo.uploadStatus === "ready");
  }
  return { refs, retainedDeletedSources: photos.filter((photo) => photo.deletedAt && retained.has(photo.id)).length };
}

async function readSourceFile(source, key, expectedBytes) {
  const file = await open(join(source, key), "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== expectedBytes) {
      throw new MigrationError("A legacy image length differs from its SQL metadata.");
    }
    const bytes = await file.readFile();
    if (bytes.length !== expectedBytes) throw new MigrationError("A legacy image changed while reading it.");
    return bytes;
  } finally {
    await file.close();
  }
}

async function createIfAbsent(write) {
  try {
    await write();
    return true;
  } catch (error) {
    if (error.code === "BlobAlreadyExists" || error.code === "ConditionNotMet") return false;
    throw error;
  }
}

export async function migrateLegacyMedia({ db, container, source, apply = false }) {
  const { refs, retainedDeletedSources } = await sourceReferences(db);
  let entries;
  try {
    entries = await readdir(source, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT" || refs.size) {
      throw new MigrationError("The legacy media directory cannot be read. Check the read-only volume mount.");
    }
    entries = [];
  }
  const directory = new Map(entries.map((entry) => [entry.name, entry]));
  const missingRequired = [...refs].filter(([key, ref]) => ref.required && !directory.get(key)?.isFile()).length;
  if (missingRequired) throw new MigrationError(`${missingRequired} required legacy images are missing or not regular files.`);

  const summary = {
    images: 0, bytes: 0, copied: 0, reused: 0, retainedDeletedSources,
    unfinishedFiles: entries.filter(({ name }) => name.endsWith(".pending")).length,
    otherFiles: entries.filter(({ name }) => !name.endsWith(".pending") && !refs.has(name)).length,
  };
  const manifest = createHash("sha256");
  for (const key of [...refs.keys()].sort()) {
    if (!directory.get(key)?.isFile()) continue;
    const ref = refs.get(key);
    const bytes = await readSourceFile(source, key, ref.bytes);
    const hash = digest(bytes);
    if (ref.sha256 && hash !== ref.sha256) {
      throw new MigrationError("A legacy photo digest differs from its SQL metadata.");
    }
    const blob = container.getBlockBlobClient(key);
    if (apply) {
      if (await createIfAbsent(() => uploadMediaBlob(blob, bytes))) summary.copied++;
      else summary.reused++;
    }
    const copied = await downloadMediaBlob(blob);
    if (copied.contentType !== jpeg || copied.bytes.length !== ref.bytes || digest(copied.bytes) !== hash) {
      throw new MigrationError("A Blob does not match its legacy JPEG. No existing Blob was overwritten.");
    }
    manifest.update(`${key} ${ref.bytes} ${hash}\n`);
    summary.images++;
    summary.bytes += ref.bytes;
  }

  // The marker identifies this immutable source inventory without recording
  // photo IDs or contents. The SQL rows and source volume are never changed.
  const manifestSha256 = manifest.digest("hex");
  const marker = container.getBlockBlobClient(MEDIA_IMPORT_MARKER);
  const record = Buffer.from(JSON.stringify({ version: 1, images: summary.images, bytes: summary.bytes, manifestSha256 }));
  const metadata = { manifestsha256: manifestSha256 };
  if (apply) await createIfAbsent(() => marker.upload(record, record.length, {
    ...requestOptions(),
    conditions: { ifNoneMatch: "*" },
    blobHTTPHeaders: { blobContentType: "application/json" },
    metadata,
  }));
  const { contentType, contentLength, metadata: observed } = await marker.getProperties(requestOptions());
  if (contentType !== "application/json" || contentLength !== record.length || observed?.manifestsha256 !== manifestSha256) {
    throw new MigrationError("The Blob completion marker does not match this verified migration inventory.");
  }
  return summary;
}

async function main() {
  let args;
  try {
    ({ values: args } = parseArgs({ options: {
      apply: { type: "boolean" }, "verify-only": { type: "boolean" }, source: { type: "string" },
    } }));
  } catch {
    throw new MigrationError("Use --apply or --verify-only with optional --source ABSOLUTE_PATH.");
  }
  const source = args.source ?? "/data/roman-media";
  if (Boolean(args.apply) === Boolean(args["verify-only"]) || !isAbsolute(source)) {
    throw new MigrationError("Use --apply or --verify-only with optional --source ABSOLUTE_PATH.");
  }
  const db = new PrismaClient({ datasourceUrl: getRomanDatabaseUrl() });
  try {
    const container = await ensurePrivateMediaContainer({ initialize: !!args.apply && process.env.ROMAN_LOCAL_BLOB === "1" });
    const summary = await migrateLegacyMedia({ db, container, source, apply: !!args.apply });
    console.log(JSON.stringify({ mode: args.apply ? "apply" : "verify-only", ...summary }));
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    const detail = error instanceof MigrationError || error instanceof RomanSqlConfigurationError ? error.message :
      "Check the Roman SQL connection, private Blob container, and legacy media mount.";
    console.error(`Roman media migration failed. ${detail}`);
    process.exitCode = 1;
  }
}
