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
        'export { purgeExpiredCustomerContent } from "./admin/retention/retention.server";',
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

  const photo = await database.windowPhoto.create({
    data: {
      id: randomUUID(), ownerId: owner.id, conversationId: expired.id,
      requestId: randomUUID(), requestHash: "1".repeat(64), title: privateText, assetKey: paths.source,
      createdAt: old, sha256: "2".repeat(64), width: 4, height: 4, bytes: 3,
      consentVersion: "fixture", consentAt: old, uploadStatus: "ready", analysisJson: JSON.stringify(privateText),
    },
  });
  const freshPhoto = await database.windowPhoto.create({
    data: {
      id: randomUUID(), ownerId: owner.id, conversationId: current.id,
      requestId: randomUUID(), requestHash: "3".repeat(64), title: privateText, assetKey: randomUUID() + ".jpg",
      createdAt: fresh, sha256: "4".repeat(64), width: 4, height: 4, bytes: 3,
      consentVersion: "fixture", consentAt: fresh, uploadStatus: "ready",
    },
  });
  const preview = await database.visualizationJob.create({
    data: {
      id: randomUUID(), ownerId: owner.id, windowId: photo.id, conversationId: current.id, requestId: randomUUID(),
      requestHash: "5".repeat(64), windowRevision: 1, windowTitle: privateText, sourceAssetKey: paths.source,
      productPath: "/products/test", productTitle: privateText, productJson: JSON.stringify(privateText),
      referencesJson: JSON.stringify([privateText]), targetDescription: privateText, promptVersion: "fixture",
      width: 4, height: 4, reservedBytes: 0, resultKey: paths.preview, resultBytes: 3, status: "completed", deadlineAt: fresh,
    },
  });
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
