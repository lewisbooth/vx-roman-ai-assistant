import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestDatabase } from "./helpers/database.mjs";

const bundle = await build({
  entryPoints: ["admin/quota/seed.server.ts"], bundle: true, write: false,
  format: "cjs", platform: "node", external: ["@prisma/client"],
});
const bundled = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
  createRequire(import.meta.url), bundled, bundled.exports,
);
const { seedLegacyQuotaLedger } = bundled.exports;

test("startup seeds recent legacy costs once across replicas, preserving ownership and existing holds", async () => {
  const fixture = await createTestDatabase();
  const db = new PrismaClient({ datasourceUrl: fixture.url });
  const replica = new PrismaClient({ datasourceUrl: fixture.url });
  try {
    const cutover = new Date("2026-12-04T14:00:00Z");
    const rollingDay = 24 * 60 * 60_000;
    const time = (offset) => new Date(+cutover + offset);
    const original = await db.romanQuotaSettings.findUniqueOrThrow({ where: { id: 1 } });
    assert.ok(original.providerSpendCutoverAt instanceof Date);
    assert.equal(original.providerSpendSeededAt, null);
    await db.romanQuotaSettings.update({ where: { id: 1 }, data: { providerSpendCutoverAt: cutover } });

    const shop = "hd-dev-single.myshopify.com";
    const origin = "https://hd-dev-single.myshopify.com";
    const profile = await db.romanProfile.create({ data: {
      id: randomUUID(), shop, origin, tokenHash: randomUUID(),
    } });
    const startSession = (startedAt) => db.romanSession.create({ data: {
      id: randomUUID(), profileId: profile.id, startedAt, lastActivityAt: startedAt,
    } });
    const visit = await startSession(time(-3_600_000));
    const nextVisit = await startSession(time(-10_000));
    const chat = await db.conversation.create({ data: {
      id: randomUUID(), shop, origin, romanProfileId: profile.id,
      credentialHash: randomUUID(), credentialExpiresAt: cutover,
    } });
    const assistant = await db.conversationMessage.create({ data: {
      id: randomUUID(), conversationId: chat.id, role: "assistant",
      status: "complete", sequence: 0, requestId: randomUUID(), createdAt: visit.startedAt,
    } });
    const receipt = (createdAt, extra = {}) => ({
      id: randomUUID(), assistantId: assistant.id, conversationId: chat.id,
      model: "gpt-6.1-terra", serviceTier: "fast", status: "completed",
      inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0,
      outputTokens: 100_000, createdAt, completedAt: createdAt, ...extra,
    });
    // Identical timestamps across more than one page exercise stable keyset ordering.
    const batch = Array.from({ length: 135 }, () => receipt(time(-1_000)));
    const unknown = receipt(time(-1_000), { inputTokens: null, outputTokens: null });
    const excluded = [receipt(time(-rollingDay)), receipt(time(1))];
    const existing = receipt(time(-5_000));
    for (const group of [batch.slice(0, 100), [...batch.slice(100), unknown, ...excluded, existing]]) {
      await db.modelUsage.createMany({ data: group });
    }
    await db.providerSpendReservation.create({ data: {
      id: existing.id, kind: "model", conversationId: chat.id, sessionId: visit.id,
      reservedUsd: 0.2, chargedUsd: null, createdAt: existing.createdAt,
      windowEndsAt: new Date(+existing.createdAt + rollingDay + 90_000),
    } });
    const voice = await db.voiceSession.create({ data: {
      id: randomUUID(), conversationId: chat.id, clientId: randomUUID(), model: "gpt-live-1.1",
      status: "closed", createdAt: time(-60_000), closedAt: time(-1_000), leaseExpiresAt: cutover,
      usageSeconds: 60, usageActiveSeconds: 60, usagePausedSeconds: 0,
    } });
    const owner = await db.galleryOwner.create({ data: {
      id: randomUUID(), shop, origin, tokenHash: randomUUID(),
    } });
    const photo = await db.windowPhoto.create({ data: {
      id: randomUUID(), ownerId: owner.id, conversationId: chat.id, requestId: randomUUID(),
      requestHash: "fixture", title: "Room", assetKey: "photo", sha256: "hash",
      width: 64, height: 64, bytes: 100, consentVersion: "v2", consentAt: visit.startedAt,
    } });
    const job = await db.visualizationJob.create({ data: {
      id: randomUUID(), ownerId: owner.id, windowId: photo.id, conversationId: chat.id,
      requestId: randomUUID(), requestHash: "fixture", windowRevision: 1, windowTitle: "Room",
      sourceAssetKey: "photo", productPath: "/products/blind", productTitle: "Blind",
      promptVersion: "v37", width: 64, height: 64, deadlineAt: cutover, createdAt: nextVisit.startedAt,
    } });
    const image = await db.imageGenerationAttempt.create({ data: {
      id: randomUUID(), jobId: job.id, conversationId: chat.id, ordinal: 1,
      model: "sunburst", usageValid: true, rateSnapshotJson: "{}",
      costUsd: 0.18, costEvidence: "reported", createdAt: time(-2_000),
    } });

    await Promise.all([seedLegacyQuotaLedger(db), seedLegacyQuotaLedger(replica)]);
    const seeded = await db.romanQuotaSettings.findUniqueOrThrow({ where: { id: 1 } });
    assert.ok(seeded.providerSpendSeededAt instanceof Date);
    const rows = new Map((await db.providerSpendReservation.findMany()).map(row => [row.id, row]));
    assert.equal(rows.size, batch.length + 4);
    for (const prior of batch) {
      const row = rows.get(prior.id);
      assert.equal(Number(row.chargedUsd), 1);
      assert.equal(Number(row.reservedUsd), 0);
      assert.equal(row.sessionId, visit.id, "attach to request time, not receipt time");
      assert.equal(+row.windowEndsAt, +prior.createdAt + rollingDay);
    }
    assert.equal(rows.get(unknown.id).chargedUsd, null);
    assert.equal(Number(rows.get(unknown.id).reservedUsd), 0);
    assert.equal(Number(rows.get(existing.id).reservedUsd), 0.2);
    assert.equal(rows.get(existing.id).chargedUsd, null);
    assert.equal(Number(rows.get(voice.id).chargedUsd), 0.05);
    assert.equal(rows.get(voice.id).sessionId, visit.id);
    assert.equal(Number(rows.get(image.id).chargedUsd), 0.18);
    assert.equal(rows.get(image.id).sessionId, nextVisit.id);
    for (const row of excluded) assert.equal(rows.has(row.id), false);
    assert.equal(await db.modelUsage.count(), batch.length + 4, "physical usage is retained separately");

    const late = await db.modelUsage.create({ data: receipt(time(-1_000)) });
    await seedLegacyQuotaLedger(replica);
    assert.equal(await db.providerSpendReservation.findUnique({ where: { id: late.id } }), null);
  } finally {
    await Promise.all([db.$disconnect(), replica.$disconnect()]);
    await fixture.dispose();
  }
});
