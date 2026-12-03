import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { Prisma, PrismaClient } from "@prisma/client";
import { importLegacySqlite } from "../../dev/import-sqlite.mjs";
import { createTestDatabase } from "./helpers/database.mjs";

const legacyMigrations = new URL("../../prisma/legacy-sqlite/migrations/", import.meta.url);
const uuid = (index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const at = "2026-12-03T15:04:52.517Z";
const millis = Date.parse(at);
const sqliteUtc = "2026-12-03 15:04:52";
const uid = 9223372036854775795n;
const shop = "legacy-shop.myshopify.com";
const origin = "https://legacy-shop.example";
const photoKey = "legacy/synthetic-photo.jpg";
const sourceUrl = `https://guides.example/${"long-".repeat(250)}manual.pdf?Style=Aa`;
const sourceKey = createHash("sha256").update(sourceUrl).digest("hex");
const message = JSON.stringify([{ type: "text", text: "Tête-à-tête 🌞 ".repeat(400) }]);
const statusId = uuid(1);
const ownerId = uuid(2);
const conversationId = uuid(3);
const pictureId = uuid(4);
const previewId = uuid(5);
const assistantId = uuid(6);
const voiceId = uuid(7);
const requestId = uuid(8);
const assetHash = "e".repeat(64);

let directory, fixture, prisma, source, target, originalBytes;

function insert(db, table, data) {
  const keys = Object.keys(data);
  db.prepare(`INSERT INTO "${table}" (${keys.map((key) => `"${key}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`)
    .run(...Object.values(data));
}

async function createLegacySnapshot(filename) {
  const db = new DatabaseSync(filename);
  try {
    for (const name of (await readdir(legacyMigrations, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()) {
      db.exec(await readFile(new URL(`${name}/migration.sql`, legacyMigrations), "utf8"));
    }

    insert(db, "Session", {
      id: `offline_${shop}`, shop, state: "synthetic-state", isOnline: 1,
      accessToken: "synthetic-token", refreshToken: "synthetic-refresh-token",
      collaborator: null, expires: sqliteUtc, userId: uid,
    });
    insert(db, "ApiIncident", {
      id: statusId, kind: "outage", startedAt: millis, startedDayUtc: "2026-12-03", endedAt: at,
    });
    insert(db, "GalleryOwner", { id: ownerId, shop, origin, tokenHash: "a".repeat(64) });
    insert(db, "Conversation", {
      id: conversationId, shop, origin, credentialHash: "b".repeat(64),
      credentialExpiresAt: millis, galleryOwnerId: ownerId, selectedWindowPhotoId: pictureId,
      memoJson: JSON.stringify({ "example recess": "Synthetic window note" }),
      updatedAt: millis, nextSequence: 2, turnCount: 1, revision: 1,
    });
    insert(db, "WindowPhoto", {
      id: pictureId, ownerId, conversationId, requestId, requestHash: "c".repeat(64),
      title: "Test 🌞 upload", assetKey: photoKey, sha256: assetHash,
      width: 1000, height: 1000, bytes: 300, cleanup: 0, consentVersion: "v2",
      consentAt: at, uploadStatus: "ready", updatedAt: millis,
    });
    insert(db, "VisualizationJob", {
      id: previewId, ownerId, conversationId, windowId: pictureId, requestId,
      requestHash: "d".repeat(64), windowRevision: 1, windowTitle: "Test 🌞 upload",
      sourceAssetKey: photoKey, productPath: "/products/test", productTitle: "Test blind",
      cleanup: 0, promptVersion: "v37", status: "completed", width: 1000, height: 1000,
      resultKey: "legacy/synthetic-result.jpg", resultBytes: 311, deadlineAt: at,
      completedAt: millis,
    });
    insert(db, "ImageGenerationAttempt", {
      id: uuid(9), jobId: previewId, conversationId, ordinal: 1, model: "test-image",
      status: "completed", usageValid: 1, rateSnapshotJson: "{}", costUsd: 0.01234567,
    });
    insert(db, "ConversationContext", {
      conversationId, model: "test-context", throughSequence: 0,
      inputJson: "[]", updatedAt: millis,
    });
    insert(db, "ConversationMessage", {
      id: assistantId, conversationId, requestId, sequence: 0, role: "assistant",
      status: "complete", partsJson: message, createdAt: millis, completedAt: at,
    });
    insert(db, "ToolInvocation", {
      id: uuid(10), conversationId, assistantId, providerCallId: "call_synthetic",
      name: "lookup", argumentsJson: "{}", resultJson: "{}", status: "completed",
    });
    insert(db, "MeasurementDraft", {
      conversationId, productPath: "/products/test", width: 1111.7, height: 867,
      unit: "mm", kind: "blind", mount: "recess", updatedAt: millis,
    });
    insert(db, "MeasurementWriteReceipt", {
      conversationId, requestId, argumentsJson: "{}", resultJson: "{}",
    });
    insert(db, "VoiceSession", {
      id: voiceId, conversationId, clientId: uuid(11), status: "closed", leaseExpiresAt: at,
      usageSeconds: 1.25, usageActiveSeconds: 1, usagePausedSeconds: 0.25,
    });
    insert(db, "VoiceTranscript", {
      id: uuid(12), voiceId, conversationId, providerEventId: "evt_synthetic", sequence: 1,
      role: "user", text: "Synthetic transcript", startMs: 100, endMs: 800.5,
    });
    insert(db, "ModelUsage", {
      id: uuid(13), conversationId, assistantId, model: "test-advisor", status: "completed",
      inputTokens: 10, cachedInputTokens: 5, cacheWriteInputTokens: 2, totalTokens: 15,
      outputTokens: 5, completedAt: at,
    });
    insert(db, "GuidePdfSource", { url: sourceUrl, sha256: assetHash, verifiedAt: at });
    insert(db, "GuidePdfSummary", {
      sha256: assetHash, formatVersion: 1, summaryJson: '{"summary":"Synthetic guide"}',
      model: "test-advisor", summarizedAt: millis,
    });
  } finally {
    db.close();
  }
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "roman-sqlite-import-"));
  source = join(directory, "legacy.sqlite");
  await createLegacySnapshot(source);
  originalBytes = await readFile(source);
  fixture = await createTestDatabase();
  prisma = new PrismaClient({ datasourceUrl: fixture.url });
  const [row] = await prisma.$queryRaw`SELECT CAST(DB_NAME() AS nvarchar(128)) AS databaseName`;
  target = row.databaseName;
});

after(async () => {
  await prisma?.$disconnect();
  await fixture?.dispose();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const invoke = (overrides = {}) => importLegacySqlite({
  source, target, prisma, models: Prisma.dmmf.datamodel.models, ...overrides,
});

test("SQLite cutover verifies the named target, copies all Roman tables, and only rechecks an identical rerun", async () => {
  await assert.rejects(invoke({ target: "wrong-target" }), /explicitly named target/);
  assert.equal(await prisma.conversation.count(), 0);

  const receipt = await invoke();
  assert.equal(receipt.status, "imported");
  assert.ok(Prisma.dmmf.datamodel.models.some(({ name }) => name === "RomanSqliteImport"));
  assert.equal(Object.hasOwn(receipt.tables, "RomanSqliteImport"), false);
  assert.equal(Object.values(receipt.tables).length, 17);
  assert.ok(Object.values(receipt.tables).every((count) => count === 1));
  assert.deepEqual(await readFile(source), originalBytes);
  const readMarker = () => prisma.$queryRaw`SELECT [importedAt] FROM [dbo].[_RomanSqliteImport] WHERE [id] = 1`;
  const initialMarker = await readMarker();
  assert.equal(initialMarker.length, 1);

  const session = await prisma.session.findUniqueOrThrow({ where: { id: `offline_${shop}` } });
  assert.equal(session.userId, uid);
  assert.equal(session.expires.toISOString(), "2026-12-03T15:04:52.000Z");
  assert.equal(session.refreshToken, "synthetic-refresh-token");
  assert.equal(session.collaborator, null);
  assert.equal(session.isOnline, true);
  const saved = await prisma.conversationMessage.findUniqueOrThrow({ where: { id: assistantId } });
  assert.equal(saved.partsJson, message);
  assert.equal(saved.completedAt.toISOString(), at);
  assert.equal(saved.createdAt.toISOString(), at);
  const guide = await prisma.guidePdfSource.findUniqueOrThrow({ where: { urlKey: sourceKey } });
  assert.equal(guide.url, sourceUrl);
  assert.equal(guide.sha256, assetHash);
  const preview = await prisma.visualizationJob.findUniqueOrThrow({ where: { id: previewId } });
  assert.equal(preview.windowId, pictureId);
  assert.equal(preview.sourceAssetKey, photoKey);
  assert.deepEqual(await invoke(), { ...receipt, status: "already-imported" });
  assert.deepEqual(await readMarker(), initialMarker);

  await prisma.$executeRaw`DELETE FROM [dbo].[_RomanSqliteImport] WHERE [id] = 1`;
  assert.deepEqual(await invoke(), { ...receipt, status: "already-imported" });
  assert.equal((await readMarker()).length, 1);

  await prisma.session.update({ where: { id: session.id }, data: { state: "updated-target" } });
  await assert.rejects(invoke(), /Target records differ.*Session/);
  assert.equal((await prisma.session.findUniqueOrThrow({ where: { id: session.id } })).state, "updated-target");
});

test("a bad late source row rolls back inserts from every preceding table", async () => {
  const declined = await createTestDatabase();
  const destination = new PrismaClient({ datasourceUrl: declined.url });
  const damaged = join(directory, "damaged.sqlite");
  try {
    const [row] = await destination.$queryRaw`SELECT CAST(DB_NAME() AS nvarchar(128)) AS databaseName`;
    await createLegacySnapshot(damaged);
    const db = new DatabaseSync(damaged);
    try {
      db.prepare('UPDATE "GuidePdfSummary" SET "formatVersion" = ?').run("invalid");
    } finally {
      db.close();
    }
    await assert.rejects(invoke({ source: damaged, target: row.databaseName, prisma: destination }),
      /Invalid legacy value in GuidePdfSummary.formatVersion/);
    assert.equal(await destination.session.count(), 0);
    assert.equal(await destination.conversationMessage.count(), 0);
    assert.equal(await destination.galleryOwner.count(), 0);
    assert.equal((await destination.$queryRaw`SELECT [id] FROM [dbo].[_RomanSqliteImport]`).length, 0);

    // An existing receipt must not let an old snapshot refill a database that
    // has been cleared since its original import.
    await destination.$executeRaw`INSERT INTO [dbo].[_RomanSqliteImport] ([id]) VALUES (1)`;
    await assert.rejects(invoke({ target: row.databaseName, prisma: destination }),
      /an import receipt and does not match the source snapshot/);
    assert.equal(await destination.session.count(), 0);
  } finally {
    await destination.$disconnect();
    await declined.dispose();
  }
});
