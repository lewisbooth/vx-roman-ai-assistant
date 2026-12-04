import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { after, before, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestDatabase } from "./helpers/database.mjs";
import { createTestMedia } from "./helpers/blob.mjs";

const require = createRequire(import.meta.url);
const shop = "hd-dev-single.myshopify.com";
const origin = `https://${shop}`;
const retentionDays = 7;
const old = new Date(Date.now() - (retentionDays + 1) * 24 * 60 * 60 * 1000);
const fresh = new Date();
let database, databaseFixture, mediaFixture, retention;
const privateText = "synthetic sensitive content";
const savedVoiceId = randomUUID();
const paths = { source: randomUUID() + ".jpg", preview: randomUUID() + ".jpg" };

before(async () => {
  databaseFixture = await createTestDatabase();
  database = new PrismaClient({ datasourceUrl: databaseFixture.url });
  global.prismaGlobal = database;
  mediaFixture = await createTestMedia();
  Object.assign(process.env, mediaFixture.env);
  const bundle = await build({
    stdin: {
      contents: [
        'export { purgeExpiredCustomerContent, readRetentionLag } from "./admin/retention/retention.server";',
        'export { cleanupDeletedMedia, gallerySnapshot, readGalleryAsset } from "./admin/visualizations/repository.server";',
        'export { saveReplyProgress } from "./admin/conversations/reply-stream-repository.server";',
      ].join("\n"),
      resolveDir: process.cwd(),
    },
    bundle: true, write: false, platform: "node", format: "cjs",
    external: ["@prisma/client", "@azure/storage-blob", "sharp", "openai"],
  });
  const module = { exports: {} };
  const setting = process.env.ROMAN_CUSTOMER_CONTENT_RETENTION_DAYS;
  process.env.ROMAN_CUSTOMER_CONTENT_RETENTION_DAYS = String(retentionDays);
  try {
    new Function("require", "module", "exports", bundle.outputFiles[0].text)(require, module, module.exports);
  } finally {
    if (setting === undefined) delete process.env.ROMAN_CUSTOMER_CONTENT_RETENTION_DAYS;
    else process.env.ROMAN_CUSTOMER_CONTENT_RETENTION_DAYS = setting;
  }
  retention = module.exports;
});

after(async () => {
  await database?.$disconnect();
  await mediaFixture?.dispose();
  await databaseFixture?.dispose();
  delete global.prismaGlobal;
});

function createChat(createdAt, ownerId) {
  return database.conversation.create({
    data: {
      id: randomUUID(), shop, origin, credentialHash: randomUUID(), credentialExpiresAt: new Date(Date.now() + 60_000),
      createdAt, galleryOwnerId: ownerId, memoJson: JSON.stringify({ text: privateText }),
    },
  });
}

function createPhoto(chat, createdAt, assetKey) {
  return database.windowPhoto.create({
    data: {
      id: randomUUID(), ownerId: chat.galleryOwnerId, conversationId: chat.id,
      requestId: randomUUID(), requestHash: "1".repeat(64), title: privateText, assetKey,
      createdAt, sha256: "2".repeat(64), width: 4, height: 4, bytes: 3,
      consentVersion: "fixture", consentAt: createdAt, uploadStatus: "ready", analysisJson: JSON.stringify(privateText),
    },
  });
}

function createPreview(chat, photo, resultKey, id = randomUUID()) {
  return database.visualizationJob.create({
    data: {
      id, ownerId: photo.ownerId, windowId: photo.id, conversationId: chat.id, requestId: randomUUID(),
      requestHash: "5".repeat(64), windowRevision: photo.revision, windowTitle: privateText, sourceAssetKey: photo.assetKey,
      productPath: "/products/test", productTitle: privateText, productJson: JSON.stringify(privateText),
      referencesJson: JSON.stringify([privateText]), targetDescription: privateText, promptVersion: "fixture",
      width: 4, height: 4, reservedBytes: 0, resultKey, resultBytes: 3, status: "completed", deadlineAt: fresh,
    },
  });
}

test("expires customer content in bounded batches, preserving activity and accounting", async () => {
  const owner = await database.galleryOwner.create({ data: { id: randomUUID(), shop, origin, tokenHash: randomUUID() } });
  const expired = await createChat(old, owner.id);
  const current = await createChat(fresh, owner.id);
  const message = await database.conversationMessage.create({
    data: {
      id: randomUUID(), conversationId: expired.id, requestId: randomUUID(), sequence: 0, role: "assistant",
      status: "complete", partsJson: JSON.stringify([{ type: "text", text: privateText }]), streamStateJson: JSON.stringify(privateText),
    },
  });
  const pending = await database.conversationMessage.create({
    data: {
      id: randomUUID(), conversationId: expired.id, requestId: randomUUID(), sequence: 1, role: "assistant",
      status: "pending", streamStateJson: JSON.stringify(privateText),
    },
  });
  await database.conversationMessage.createMany({
    data: Array.from({ length: 101 }, (_, i) => ({
      id: randomUUID(), conversationId: expired.id, requestId: randomUUID(), sequence: i + 2, role: "user",
      status: "complete", partsJson: JSON.stringify([{ type: "text", text: privateText }]),
    })),
  });
  const modelUsage = await database.modelUsage.create({
    data: { id: randomUUID(), conversationId: expired.id, assistantId: message.id, model: "test-model", status: "complete", inputTokens: 41 },
  });
  const tool = await database.toolInvocation.create({
    data: {
      id: randomUUID(), conversationId: expired.id, assistantId: message.id, providerCallId: "test-call",
      name: "add_to_cart", status: "complete", argumentsJson: JSON.stringify(privateText),
      resultJson: JSON.stringify({ status: "added", text: privateText }), deliveryJson: JSON.stringify(privateText),
    },
  });
  await database.conversationContext.create({
    data: { conversationId: expired.id, model: "test-model", throughSequence: 0, inputJson: JSON.stringify(privateText) },
  });
  await database.measurementDraft.create({
    data: { conversationId: expired.id, productPath: "/products/test", width: 33, height: 22, unit: "cm", kind: "window", mount: "inside", updatedAt: old },
  });
  await database.measurementWriteReceipt.create({
    data: { conversationId: expired.id, requestId: randomUUID(), argumentsJson: JSON.stringify(privateText), resultJson: JSON.stringify(privateText) },
  });
  await database.voiceSession.create({
    data: {
      id: savedVoiceId, conversationId: expired.id, clientId: randomUUID(), leaseExpiresAt: old,
      status: "closed", usageSeconds: 51, error: privateText,
    },
  });
  const caption = await database.voiceTranscript.create({
    data: {
      id: randomUUID(), voiceId: savedVoiceId, conversationId: expired.id, providerEventId: "voice-event",
      sequence: 1, role: "user", text: privateText, startMs: 1, endMs: 2,
    },
  });
  await database.voiceCommand.create({
    data: { voiceId: savedVoiceId, kind: "answer", state: "complete", payload: privateText, result: privateText, expiresAt: old },
  });

  const photo = await createPhoto(expired, old, paths.source);
  const freshPhoto = await createPhoto(current, fresh, randomUUID() + ".jpg");
  const preview = await createPreview(current, photo, paths.preview);
  const attempt = await database.imageGenerationAttempt.create({
    data: { id: randomUUID(), jobId: preview.id, conversationId: current.id, ordinal: 1, model: "test-model", rateSnapshotJson: "{}", costUsd: 0.25 },
  });
  for (const key of Object.values(paths)) {
    await mediaFixture.container.getBlockBlobClient(key).upload("jpg", 3, { blobHTTPHeaders: { blobContentType: "image/jpeg" } });
  }

  assert.deepEqual((await retention.gallerySnapshot(owner.id)).liveWindowIds, [freshPhoto.id]);
  await assert.rejects(retention.readGalleryAsset(owner.id, "result", preview.id), /no longer available/);
  assert.equal(await retention.purgeExpiredCustomerContent(), true);
  assert.equal(await database.conversationMessage.count({ where: { conversationId: expired.id, customerContentPurgedAt: { not: null } } }), 100);
  assert.equal((await database.conversation.findUnique({ where: { id: expired.id } })).customerContentPurgedAt, null);
  await retention.purgeExpiredCustomerContent();
  const retired = await database.conversation.findUnique({ where: { id: expired.id } });
  assert.equal(retired.status, "ended");
  assert.equal(retired.memoJson, "{}");
  assert.ok(retired.customerContentPurgedAt);
  assert.equal((await database.conversation.findUnique({ where: { id: current.id } })).memoJson, JSON.stringify({ text: privateText }));
  assert.equal(await database.conversationMessage.count({ where: { conversationId: expired.id, OR: [
    { partsJson: { not: "[]" } }, { streamStateJson: { not: null } },
  ] } }), 0);
  await retention.saveReplyProgress(pending.id, { streamRevision: 1, draftRevision: 0, attempt: 1, draft: null });
  assert.equal((await database.conversationMessage.findUnique({ where: { id: pending.id } })).streamStateJson, null);
  assert.equal((await database.toolInvocation.findUnique({ where: { id: tool.id } })).resultJson, '{"status":"added"}');
  assert.equal(await database.conversationContext.count({ where: { conversationId: expired.id } }), 0);
  assert.equal(await database.measurementDraft.count({ where: { conversationId: expired.id } }), 0);
  assert.equal(await database.measurementWriteReceipt.count({ where: { conversationId: expired.id } }), 0);
  assert.equal(await database.voiceCommand.count({ where: { voiceId: savedVoiceId } }), 0);
  assert.equal((await database.voiceTranscript.findUnique({ where: { id: caption.id } })).text, "");
  assert.equal((await database.voiceSession.findUnique({ where: { id: savedVoiceId } })).usageSeconds, 51);
  assert.equal((await database.modelUsage.findUnique({ where: { id: modelUsage.id } })).inputTokens, 41);
  await retention.cleanupDeletedMedia();
  for (const key of Object.values(paths)) {
    assert.equal(await mediaFixture.container.getBlockBlobClient(key).exists(), false);
  }
  const oldPhoto = await database.windowPhoto.findUnique({ where: { id: photo.id } });
  assert.equal(oldPhoto.title, "");
  assert.equal(oldPhoto.analysisJson, null);
  assert.equal(oldPhoto.bytes, 0);
  const oldPreview = await database.visualizationJob.findUnique({ where: { id: preview.id } });
  assert.equal(oldPreview.resultKey, null);
  assert.equal(oldPreview.targetDescription, null);
  assert.equal(oldPreview.windowTitle, "");
  assert.equal(oldPreview.productJson, "{}");
  assert.equal((await database.imageGenerationAttempt.findUnique({ where: { id: attempt.id } })).costUsd, 0.25);
  assert.equal(await retention.purgeExpiredCustomerContent(), false);
});

test("failed retention transactions release the next page and retry after the problem clears", async () => {
  const owner = await database.galleryOwner.create({ data: { id: randomUUID(), shop, origin, tokenHash: randomUUID() } });
  const oldest = new Date(old.getTime() - 60_000);
  const blockedChats = Array.from({ length: 12 }, () => ({
    id: "dead1111-" + randomUUID().slice(9), shop, origin, credentialHash: randomUUID(), credentialExpiresAt: fresh,
    createdAt: oldest, memoJson: JSON.stringify({ text: privateText }),
  }));
  await database.conversation.createMany({ data: blockedChats });
  const healthy = await createChat(old, owner.id);
  const photo = await createPhoto(healthy, old, randomUUID() + ".jpg");
  // Both previews are new. The original's earlier expiry still applies to both.
  const blockedPreview = await createPreview(healthy, photo, randomUUID() + ".jpg", "dead2222-" + randomUUID().slice(9));
  const healthyPreview = await createPreview(healthy, photo, randomUUID() + ".jpg");
  const retries = database.customerContentRetentionRetry;
  const readRetries = () => retries.findMany({ orderBy: [{ kind: "asc" }, { recordId: "asc" }] });
  const makeRetriesDue = () => retries.updateMany({ data: { retryAfter: new Date(0) } });

  try {
    // These constraints reject only the marked rows in this disposable database.
    await database.$executeRaw`ALTER TABLE dbo.Conversation ADD CONSTRAINT fixture_chat_purge
      CHECK (id NOT LIKE 'dead1111-%' OR customerContentPurgedAt IS NULL)`;
    await database.$executeRaw`ALTER TABLE dbo.VisualizationJob ADD CONSTRAINT fixture_preview_purge
      CHECK (id NOT LIKE 'dead2222-%' OR customerContentPurgedAt IS NULL)`;
    await retention.purgeExpiredCustomerContent();
    await retention.purgeExpiredCustomerContent();
    assert.ok((await database.conversation.findUniqueOrThrow({ where: { id: healthy.id } })).customerContentPurgedAt);
    assert.ok((await database.visualizationJob.findUniqueOrThrow({ where: { id: healthyPreview.id } })).customerContentPurgedAt);
    assert.equal((await database.visualizationJob.findUniqueOrThrow({ where: { id: blockedPreview.id } })).productTitle, privateText);
    assert.equal((await database.windowPhoto.findUniqueOrThrow({ where: { id: photo.id } })).customerContentPurgedAt, null);

    const deferred = await readRetries();
    assert.deepEqual(deferred.map(row => row.recordId).sort(),
      [...blockedChats.map(row => row.id), blockedPreview.id, photo.id].sort());
    assert.equal(await retention.purgeExpiredCustomerContent(), false, "only deferred items remain");
    assert.deepEqual(await readRetries(), deferred, "idle sweeps respect the original retry deadline");
    const lag = await retention.readRetentionLag();
    assert.ok(lag.photo > 23 * 3600 && lag.photo < 25 * 3600);
    assert.equal(lag.preview, lag.photo, "the blocked preview reports its original's overdue age");
    assert.equal(lag.chat, lag.photo + 60, "deferred heads still contribute to the oldest overdue age");

    await makeRetriesDue();
    // Independent passes share the same SQL claims even when they start together.
    await Promise.all([retention.purgeExpiredCustomerContent(), retention.purgeExpiredCustomerContent()]);
    const retried = await readRetries();
    assert.deepEqual(retried.map(row => row.recordId), deferred.map(row => row.recordId));
    assert.ok(retried.every(row => row.retryAfter > fresh), "persistent failures get another backoff");
  } finally {
    await database.$executeRaw`ALTER TABLE dbo.Conversation DROP CONSTRAINT IF EXISTS fixture_chat_purge`;
    await database.$executeRaw`ALTER TABLE dbo.VisualizationJob DROP CONSTRAINT IF EXISTS fixture_preview_purge`;
  }

  // A recovered retry that is already eligible wins its place ahead of a full
  // page of newly expired chats, even when new work keeps arriving.
  const newlyExpiredAt = new Date(Date.now() - retentionDays * 86_400_000 - 1000);
  const newChats = await Promise.all(Array.from({ length: 12 }, () => createChat(newlyExpiredAt, owner.id)));
  await retries.updateMany({ data: { retryAfter: new Date(Date.now() - 60_000) } });
  await retention.purgeExpiredCustomerContent();
  assert.equal(await database.conversation.count({ where: {
    id: { in: newChats.map(chat => chat.id) }, customerContentPurgedAt: null,
  } }), 12);
  await retention.purgeExpiredCustomerContent();
  assert.equal(await retention.purgeExpiredCustomerContent(), false);
  assert.deepEqual(await readRetries(), []);
  assert.deepEqual(await retention.readRetentionLag(), { chat: null, photo: null, preview: null });
  assert.equal((await database.windowPhoto.findUniqueOrThrow({ where: { id: photo.id } })).analysisJson, null);
  assert.equal((await database.visualizationJob.findUniqueOrThrow({ where: { id: blockedPreview.id } })).productTitle, "");
});
