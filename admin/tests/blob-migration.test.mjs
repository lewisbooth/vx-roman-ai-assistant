import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PrismaClient } from "@prisma/client";
import sharp from "sharp";
import { MEDIA_IMPORT_MARKER } from "../visualizations/blob-client.server.mjs";
import { migrateLegacyMedia } from "../../dev/migrate-media.mjs";
import { createTestMedia } from "./helpers/blob.mjs";
import { createTestDatabase } from "./helpers/database.mjs";

const mediaKey = (id) => `${id}.jpg`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const makeJpeg = (background) => sharp({ create: { width: 8, height: 8, channels: 3, background } }).jpeg().toBuffer();

async function seed(db) {
  const shop = "migration-fixture.myshopify.com";
  const origin = "https://migration-fixture.example";
  const ownerId = randomUUID();
  const conversationId = randomUUID();
  const now = new Date();
  await db.galleryOwner.create({ data: { id: ownerId, shop, origin, tokenHash: "a".repeat(64) } });
  await db.conversation.create({ data: {
    id: conversationId, galleryOwnerId: ownerId, shop, origin,
    credentialHash: "b".repeat(64), credentialExpiresAt: now,
  } });
  const original = await makeJpeg("navy");
  async function photo(uploadStatus = "ready", deletedAt = null) {
    const id = randomUUID();
    return db.windowPhoto.create({ data: {
      id, ownerId, conversationId, requestId: randomUUID(), requestHash: "c".repeat(64),
      title: "Synthetic room", assetKey: mediaKey(id), sha256: sha256(original),
      width: 8, height: 8, bytes: original.length, consentVersion: "fixture",
      consentAt: now, uploadStatus, deletedAt,
    } });
  }
  const visible = await photo();
  const retained = await photo("ready", now);
  const detached = await photo("ready", now);
  const savedPending = await photo("saving");
  const unfinished = await photo("saving");
  const result = await makeJpeg("orange");
  const resultKey = mediaKey(randomUUID());
  await db.visualizationJob.create({ data: {
    id: randomUUID(), ownerId, conversationId, requestId: randomUUID(), requestHash: "d".repeat(64),
    windowId: retained.id, windowRevision: 1, windowTitle: "Synthetic room", sourceAssetKey: retained.assetKey,
    productPath: "/products/synthetic-blind", productTitle: "Synthetic blind", cleanup: true,
    promptVersion: "fixture", status: "completed", width: 8, height: 8, reservedBytes: 0,
    resultKey, resultBytes: result.length, deadlineAt: now, completedAt: now,
  } });
  return { original, result, resultKey, visible, retained, detached, savedPending, unfinished };
}

test("legacy migration copies and verifies owned media without reviving deleted originals or pending files", async (t) => {
  const fixture = await createTestDatabase();
  const db = new PrismaClient({ datasourceUrl: fixture.url });
  t.after(async () => {
    try { await db.$disconnect(); } finally { await fixture.dispose(); }
  });
  const source = await mkdtemp(join(tmpdir(), "roman-media-migration-"));
  t.after(() => rm(source, { recursive: true, force: true }));
  const media = await createTestMedia();
  t.after(media.dispose);
  const { container } = media;
  const marker = container.getBlockBlobClient(MEDIA_IMPORT_MARKER);
  const { original, result, visible, retained, detached, savedPending, unfinished, resultKey } = await seed(db);
  const assets = new Map([
    [visible.assetKey, original], [retained.assetKey, original], [savedPending.assetKey, original], [resultKey, result],
  ]);
  const ignored = new Map([[detached.assetKey, original], [`${unfinished.assetKey}.pending`, original]]);
  const bytes = 3 * original.length + result.length;
  const expected = { images: 4, bytes, retainedDeletedSources: 1, unfinishedFiles: 1, otherFiles: 1 };
  const run = (apply = false) => migrateLegacyMedia({ db, container, source, apply });
  await Promise.all([...assets, ...ignored].filter(([key]) => key !== resultKey).map(([key, raw]) => writeFile(join(source, key), raw)));
  const names = async () => {
    const listed = [];
    for await (const blob of container.listBlobsFlat()) listed.push(blob.name);
    return listed.sort();
  };

  await assert.rejects(() => run(true), /1 required legacy images are missing/);
  assert.deepEqual(await names(), []);
  await writeFile(join(source, resultKey), result);
  await assert.rejects(() => run(), { statusCode: 404 });
  assert.deepEqual(await names(), [], "verification performs no writes");

  const blocked = container.getBlockBlobClient(resultKey);
  await blocked.upload(original, original.length, { blobHTTPHeaders: { blobContentType: "image/jpeg" } });
  await assert.rejects(() => run(true), /No existing Blob was overwritten/);
  assert.deepEqual(await blocked.downloadToBuffer(), original);
  assert.equal(await marker.exists(), false);
  await blocked.delete();

  const { copied, reused, ...completed } = await run(true);
  assert.equal(copied + reused, 4);
  assert.deepEqual(completed, expected);
  assert.deepEqual(await run(true), { ...expected, copied: 0, reused: 4 });
  const markerProof = await marker.getProperties();
  const record = JSON.parse((await marker.downloadToBuffer()).toString("utf8"));
  assert.match(record.manifestSha256, /^[0-9a-f]{64}$/u);
  assert.deepEqual(record, { version: 1, images: 4, bytes, manifestSha256: record.manifestSha256 });
  assert.deepEqual(await run(), { ...expected, copied: 0, reused: 0 });
  assert.equal((await marker.getProperties()).etag, markerProof.etag);
  assert.deepEqual(await names(), [...assets.keys(), MEDIA_IMPORT_MARKER].sort());

  await writeFile(join(source, visible.assetKey), Buffer.alloc(original.length));
  await assert.rejects(() => run(), /legacy photo digest differs from its SQL metadata/);
  await writeFile(join(source, visible.assetKey), original);
  assert.deepEqual((await readdir(source)).sort(), [...assets.keys(), ...ignored.keys()].sort());
  for (const [key, raw] of [...assets, ...ignored]) assert.deepEqual(await readFile(join(source, key)), raw);
  for (const [key, raw] of assets) assert.deepEqual(await container.getBlobClient(key).downloadToBuffer(), raw);
  assert.deepEqual(await db.windowPhoto.findUnique({ where: { id: retained.id } }), retained);
  assert.deepEqual(await db.windowPhoto.findUnique({ where: { id: savedPending.id } }), savedPending);
});
