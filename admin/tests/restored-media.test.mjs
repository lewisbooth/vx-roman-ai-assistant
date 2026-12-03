import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { PrismaClient } from "@prisma/client";
import { galleryAccess } from "../operations/revoke-gallery-access.mjs";
import { verifyRestoredMedia } from "../operations/verify-restored-media.mjs";
import { uploadMediaBlob } from "../visualizations/blob-client.server.mjs";
import { createTestMedia } from "./helpers/blob.mjs";
import { createTestDatabase } from "./helpers/database.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");

test("restored pair retains comparison originals and detects missing, corrupt and orphaned blobs", async t => {
  const database = await createTestDatabase();
  const db = new PrismaClient({ datasourceUrl: database.url });
  t.after(async () => { await db.$disconnect(); await database.dispose(); });
  const media = await createTestMedia();
  t.after(() => media.dispose());
  const { container } = media;
  const [target] = await db.$queryRaw`SELECT DB_NAME() AS [name]`;
  const verifyCli = name => spawnSync(process.execPath, ["admin/operations/verify-restored-media.mjs"], {
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      ROMAN_RESTORE_DATABASE_URL: database.url,
      ROMAN_RESTORE_DATABASE_NAME: name,
      ROMAN_RESTORE_BLOB_CONTAINER: media.env.ROMAN_BLOB_CONTAINER,
      ROMAN_RESTORE_BLOB_SERVICE_URL: "",
      ROMAN_RESTORE_BLOB_CONNECTION_STRING: media.env.ROMAN_BLOB_CONNECTION_STRING,
    },
  });
  const makeOwner = async shop => {
    const owner = await db.galleryOwner.create({ data: {
      id: randomUUID(), shop, origin: "https://example.invalid", tokenHash: hash(randomUUID()),
    } });
    const chat = await db.conversation.create({ data: {
      id: randomUUID(), shop, origin: owner.origin, galleryOwnerId: owner.id,
      credentialHash: hash(randomUUID()), credentialExpiresAt: new Date(Date.now() + 86_400_000),
    } });
    return { owner, chat };
  };
  const { owner, chat } = await makeOwner("example.myshopify.com");
  const other = await makeOwner("other.myshopify.com");
  const bytes = Buffer.from("synthetic image bytes");
  const photo = async deletedAt => {
    const id = randomUUID();
    return db.windowPhoto.create({ data: {
      id, ownerId: owner.id, conversationId: chat.id, requestId: randomUUID(), requestHash: hash(id),
      title: "Synthetic fixture", assetKey: id + ".jpg", sha256: hash(bytes), width: 1, height: 1,
      bytes: bytes.length, consentVersion: "test", consentAt: new Date(), uploadStatus: "ready", deletedAt,
    } });
  };
  const visible = await photo(null);
  const original = await photo(new Date());
  const released = await photo(new Date());
  const resultKey = randomUUID() + ".jpg";
  const makeJob = (window, status, key) => db.visualizationJob.create({ data: {
    id: randomUUID(), ownerId: owner.id, windowId: window.id, conversationId: chat.id, requestId: randomUUID(),
    requestHash: hash(randomUUID()), windowRevision: 1, windowTitle: window.title, sourceAssetKey: window.assetKey,
    productPath: "/products/test", productTitle: "Fixture", cleanup: true, promptVersion: "test",
    status, width: 1, height: 1, resultKey: key, resultBytes: key ? bytes.length : null, deadlineAt: new Date(),
  } });
  await makeJob(original, "completed", resultKey);
  await makeJob(released, "failed", null);
  const put = (key, data = bytes) => uploadMediaBlob(container.getBlockBlobClient(key), data);
  for (const key of [visible.assetKey, original.assetKey, resultKey]) await put(key);

  assert.equal(verifyCli("wrong_restore_target").status, 2);
  const valid = verifyCli(target.name);
  assert.equal(valid.status, 0, valid.stderr);
  const clean = JSON.parse(valid.stdout);
  assert.deepEqual(clean.issues, {});
  assert.deepEqual([clean.uploads, clean.keptOriginals, clean.previews, clean.verifiedBlobs, clean.sha256Verified], [1, 1, 1, 3, 2]);

  await container.getBlockBlobClient(original.assetKey).delete();
  await container.getBlockBlobClient(visible.assetKey).delete();
  await put(visible.assetKey, Buffer.alloc(bytes.length, 42));
  await container.getBlockBlobClient(resultKey).delete();
  await put(resultKey, Buffer.from("different length"));
  await put(randomUUID() + ".jpg");
  const broken = await verifyRestoredMedia(db, container);
  assert.deepEqual(broken.issues, { missingBlob: 1, lengthMismatch: 1, sha256Mismatch: 1, unexpectedBlob: 1 });
  assert.equal(broken.verifiedBlobs, 0);

  assert.deepEqual(await galleryAccess(db, owner.shop, owner.id), { conversations: 1, revoked: false });
  await assert.rejects(galleryAccess(db, other.owner.shop, owner.id, true));
  await galleryAccess(db, owner.shop, owner.id, true);
  const revoked = await db.galleryOwner.findUniqueOrThrow({ where: { id: owner.id } });
  await galleryAccess(db, owner.shop, owner.id, true);
  assert.deepEqual(await galleryAccess(db, owner.shop, owner.id), { conversations: 1, revoked: true });
  assert.deepEqual((await db.galleryOwner.findUniqueOrThrow({ where: { id: owner.id } })).revokedAt, revoked.revokedAt);
  const revokedChat = await db.conversation.findUniqueOrThrow({ where: { id: chat.id } });
  assert.ok(revokedChat.credentialExpiresAt <= new Date());
  assert.notEqual(revokedChat.credentialHash, chat.credentialHash);
  assert.equal((await db.galleryOwner.findUniqueOrThrow({ where: { id: other.owner.id } })).revokedAt, null);
  assert.deepEqual((await db.conversation.findUniqueOrThrow({ where: { id: other.chat.id } })).credentialExpiresAt, other.chat.credentialExpiresAt);
});
