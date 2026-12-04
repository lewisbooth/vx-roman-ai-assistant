import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestDatabase } from "./helpers/database.mjs";

const bundle = await build({
  entryPoints: ["admin/quota/spend.server.ts"], bundle: true, write: false,
  format: "cjs", platform: "node", external: ["@prisma/client"],
});
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
  createRequire(import.meta.url), module, module.exports,
);
const { readQuotaSpend } = module.exports;
let fixture, db;
before(async () => {
  fixture = await createTestDatabase();
  db = new PrismaClient({ datasourceUrl: fixture.url });
});
after(async () => {
  await db?.$disconnect();
  await fixture?.dispose();
});

test("exact trailing-day spend includes all shops and legacy receipts while each visit shares spend across chats and Gallery work", async () => {
  const now = new Date("2026-12-03T15:30:00Z");
  const cutoff = new Date("2026-12-02T15:30:00.001Z");
  const shop = "first.myshopify.com";
  const origin = "https://first.myshopify.com";
  const profileId = randomUUID();
  const ownerId = randomUUID();
  await db.romanProfile.create({ data: { id: profileId, shop, origin, tokenHash: randomUUID() } });
  await db.galleryOwner.create({ data: { id: ownerId, shop, origin, tokenHash: randomUUID() } });
  const makeSession = (startedAt) => db.romanSession.create({ data: {
    id: randomUUID(), profileId, startedAt, lastActivityAt: startedAt,
  } });
  const first = await makeSession(cutoff);
  const current = await makeSession(new Date("2026-12-03T15:00:00Z"));
  async function chat(extra) {
    return db.conversation.create({ data: {
      id: randomUUID(), shop, origin, credentialHash: randomUUID(), credentialExpiresAt: now, ...extra,
    } });
  }
  const oldChat = await chat({ romanProfileId: profileId, status: "ended" });
  const currentChat = await chat({ romanProfileId: profileId });
  const galleryChat = await chat({ romanProfileId: profileId, galleryOwnerId: ownerId, status: "ended" });
  const legacyChat = await chat({ shop: "second.myshopify.com", origin: "https://second.myshopify.com" });
  let sequence = 0;
  async function tokenReceipt(conversationId, createdAt, extra = {}, initiatedAt = createdAt) {
    const id = randomUUID();
    await db.conversationMessage.create({ data: {
      id, conversationId, role: "assistant", sequence: sequence++, requestId: randomUUID(), status: "completed",
      createdAt: initiatedAt,
    } });
    // 500,000 output tokens at the dated GPT-6.1 Terra Fast rate cost $5.
    return db.modelUsage.create({ data: {
      id: randomUUID(), conversationId, assistantId: id, model: "gpt-6.1-terra", serviceTier: "fast",
      status: "completed", inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0,
      outputTokens: 500_000, createdAt, ...extra,
    } });
  }
  await tokenReceipt(oldChat.id, new Date(cutoff.getTime() - 1));
  await tokenReceipt(oldChat.id, cutoff);
  // A late model attempt on the original request still belongs to the first visit.
  await tokenReceipt(oldChat.id, now, {}, cutoff);
  await tokenReceipt(oldChat.id, current.startedAt);
  // The first model dispatch can be timestamped a millisecond before the
  // database admitted its originating request to the new visit.
  await tokenReceipt(oldChat.id, new Date(current.startedAt.getTime() - 1), {}, current.startedAt);
  await tokenReceipt(currentChat.id, now);
  await tokenReceipt(legacyChat.id, now);
  await tokenReceipt(legacyChat.id, now, { status: "failed", inputTokens: null, outputTokens: null });
  // Gallery processing remains attributable with all of its conversation work ended.
  const photo = await db.windowPhoto.create({ data: {
    id: randomUUID(), ownerId, conversationId: galleryChat.id, requestId: randomUUID(), requestHash: "request",
    title: "Room", assetKey: "photo", sha256: "hash", width: 1024, height: 1024, bytes: 4,
    consentVersion: "v2", consentAt: now, uploadStatus: "ready",
  } });
  const job = await db.visualizationJob.create({ data: {
    id: randomUUID(), ownerId, windowId: photo.id, conversationId: galleryChat.id, requestId: randomUUID(),
    requestHash: "image", windowRevision: 1, windowTitle: photo.title, sourceAssetKey: photo.assetKey,
    productPath: "/products/blind", productTitle: "Blind", promptVersion: "v37",
    width: 1024, height: 1024, deadlineAt: now, status: "completed", createdAt: current.startedAt,
  } });
  for (const [index, usd] of [1.25, 2].entries()) {
    await db.imageGenerationAttempt.create({ data: {
      id: randomUUID(), jobId: job.id, conversationId: galleryChat.id, ordinal: index + 1,
      model: "sunburst", usageValid: true, rateSnapshotJson: "{}", costUsd: usd,
      costEvidence: index ? "estimated" : "reported", createdAt: now,
    } });
  }
  const voice = await db.voiceSession.create({ data: {
    id: randomUUID(), conversationId: currentChat.id, clientId: randomUUID(), providerId: "live",
    model: "gpt-live-1.1", status: "active", createdAt: new Date(now.getTime() - 60_000),
    leaseExpiresAt: new Date(now.getTime() + 15_000),
  } });
  const spend = (scope) => readQuotaSpend(db, { now, ...scope });
  assert.deepEqual(await spend({ sessionId: current.id }), {
    rollingUsd: 33.30, sessionUsd: 18.30, rollingUnpriced: 1, sessionUnpriced: 0,
    rollingReservedUsd: 0, sessionReservedUsd: 0,
  });
  assert.equal((await spend({ sessionId: first.id })).sessionUsd, 10);
  assert.equal((await spend({ conversationId: legacyChat.id })).sessionUsd, 5);
  // Provider's standby split replaces the provisional one-minute active charge.
  await db.voiceSession.update({ where: { id: voice.id }, data: {
    usageSeconds: 60, usageActiveSeconds: 0, usagePausedSeconds: 60,
  } });
  assert.ok(Math.abs((await spend({ sessionId: current.id })).rollingUsd - 33.27) < 1e-10);
});
