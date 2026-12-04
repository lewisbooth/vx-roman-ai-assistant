import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import sharp from "sharp";
import { createTestMedia } from "./helpers/blob.mjs";
import { createTestDatabase, createTestShopperProfile } from "./helpers/database.mjs";

const require = createRequire(import.meta.url);
const observation = {
  image_kind: "room_photo", summary: "A neutral room with one tall window.", colours: ["cream"], decor_style: ["simple"], notable_features: [],
  windows: { visible_count: 1, count_confidence: "high", count_note: "", items: [{ id: 1, location: "centre", opening_type: "standard_window", opening_type_confidence: "high", recess: "unknown", recess_confidence: "low", aspect_ratio_width_over_height: 0.5, aspect_ratio_confidence: "high", visibility: "full", current_coverings: [], uncertainties: [] }] }, limitations: [],
};
const bundle = await build({
  stdin: { contents: `export * from './admin/visualizations/repository.server'; export * from './admin/visualizations/analysis.server'; export * from './shared/room-analysis';`, resolveDir: process.cwd() },
  bundle: true, write: false, format: "cjs", platform: "node", external: ["@azure/identity", "@azure/storage-blob", "@prisma/client", "sharp"],
  plugins: [{ name: "analysis-provider", setup(builder) {
    builder.onLoad({ filter: /visualizations[\\/]analysis-provider\.server\.ts$/ }, () => ({
      contents: `export const ROOM_ANALYSIS_TIMEOUT_MS=30000;
      export const ROOM_ANALYSIS_MODEL='gpt-6-luna';
      export const ROOM_ANALYSIS_MAX_OUTPUT_TOKENS=2400;
      export const analysisUsage=(id,status)=>({id,status,model:ROOM_ANALYSIS_MODEL,serviceTier:null,inputTokens:null,cachedInputTokens:null,cacheWriteInputTokens:null,outputTokens:null,reasoningTokens:null,totalTokens:null});
      export const analyzeRoomPhoto=(...args)=>global.__roomAnalysis.provider(...args);`, loader: "ts",
    }));
  } }],
});
const load = () => { const module = { exports: {} }; new Function("require", "module", "exports", bundle.outputFiles[0].text)(require, module, module.exports); return module.exports; };
const envNames = ["ROMAN_BLOB_CONNECTION_STRING", "ROMAN_BLOB_CONTAINER", "ROMAN_BLOB_SERVICE_URL", "ROMAN_VISUALIZATIONS_ENABLED", "ROMAN_VISUALIZATIONS_SHOPS", "OPENAI_API_KEY"];
const savedEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
const savedPrisma = global.prismaGlobal;
const savedProvider = global.__roomAnalysis;
const shop = "test.myshopify.com";
let databaseFixture, mediaFixture, database, api, bytes, calls, provider;
function gate() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
async function until(check) { for (let i = 0; i < 200; i++) { if (await check()) return; await pause(10); } throw new Error("Analysis did not settle."); }
async function settled(id) {
  let photo;
  await until(async () => { photo = await database.windowPhoto.findUniqueOrThrow({ where: { id } }); return !["queued", "analyzing"].includes(photo.analysisStatus); });
  await pause(25);
  return photo;
}
async function fixture() {
  const owner = await database.galleryOwner.create({ data: { id: randomUUID(), shop, origin: "https://test.example", tokenHash: randomUUID() } });
  const romanProfileId = await createTestShopperProfile(database, owner.shop, owner.origin);
  const conversation = await database.conversation.create({ data: { id: randomUUID(), shop: owner.shop, origin: owner.origin, galleryOwnerId: owner.id, romanProfileId, credentialHash: randomUUID(), credentialExpiresAt: new Date(Date.now() + 60000) } });
  const upload = { requestId: randomUUID(), title: "Living room", consent: true, bytes, contentType: "image/jpeg" };
  return { owner, conversation, upload };
}
before(async () => {
  mediaFixture = await createTestMedia();
  databaseFixture = await createTestDatabase();
  const datasourceUrl = databaseFixture.url;
  database = new PrismaClient({ datasourceUrl }); global.prismaGlobal = database;
  await database.session.create({ data: {
    id: `offline_${shop}`, shop, state: "", scope: "write_app_proxy", accessToken: "fixture-offline-token",
  } });
  Object.assign(process.env, { ...mediaFixture.env, ROMAN_VISUALIZATIONS_ENABLED: "true", ROMAN_VISUALIZATIONS_SHOPS: "", OPENAI_API_KEY: "synthetic" });
  bytes = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#e0d0c0" } }).jpeg().toBuffer();
});
beforeEach(async () => {
  await database.providerSpendReservation.deleteMany();
  await database.shopifyInstallationState.deleteMany();
  await database.modelUsage.deleteMany(); await database.conversationMessage.deleteMany(); await database.windowPhoto.deleteMany(); await database.conversation.deleteMany(); await database.galleryOwner.deleteMany();
  calls = [];
  provider = async (_bytes, options) => {
    await options.onUsage({ id: options.usageId, model: "gpt-6-luna", serviceTier: "priority", status: "completed", inputTokens: 100, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 50, reasoningTokens: 0, totalTokens: 150 });
    return observation;
  };
  global.__roomAnalysis = { provider: (...args) => { calls.push(args); return provider(...args); } };
  api = load();
});
after(async () => {
  await database?.$disconnect();
  await databaseFixture?.dispose();
  await mediaFixture?.dispose();
  global.prismaGlobal = savedPrisma; global.__roomAnalysis = savedProvider;
  for (const key of envNames) { if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key]; }
});

test("each new consented upload queues one analysis, caches metadata and attributes usage to its upload event", async () => {
  const f = await fixture();
  const photo = await api.saveWindow(f.owner, f.conversation.id, f.upload);
  assert.equal(photo.analysis.status, "queued");
  const done = await settled(photo.id);
  assert.equal(done.analysisStatus, "completed"); assert.equal(done.analysisAttempts, 1); assert.equal(calls.length, 1);
  assert.deepEqual((await api.readWindowAnalysis(f.owner.id, photo.id)).observations, observation);
  await api.saveWindow(f.owner, f.conversation.id, f.upload); await pause(25);
  assert.equal(calls.length, 1);
  const usage = await database.modelUsage.findMany(); assert.equal(usage.length, 1); assert.equal(usage[0].assistantId, photo.id); assert.equal(usage[0].inputTokens, 100);
  const reservation = await database.providerSpendReservation.findUniqueOrThrow({ where: { id: usage[0].id } });
  assert.equal(Number(reservation.chargedUsd), 0.00007);
  assert.ok(Number(reservation.reservedUsd) > Number(reservation.chargedUsd));
  assert.equal(await database.conversationMessage.count(), 1, "analysis creates no second message");
  await assert.rejects(api.readWindowAnalysis(randomUUID(), photo.id), error => error.status === 404);
});
test("a bounded or cancelled wait does not stop analysis after End Chat", async () => {
  const f = await fixture(); const release = gate(); const normal = provider;
  provider = async (...args) => { await release.promise; return normal(...args); };
  const photo = await api.saveWindow(f.owner, f.conversation.id, f.upload);
  await until(() => calls.length === 1);
  const pending = await api.waitForWindowAnalysis(f.owner.id, photo.id, 20);
  assert.equal(pending.status, "analyzing");
  const controller = new AbortController(); controller.abort();
  await assert.rejects(api.waitForWindowAnalysis(f.owner.id, photo.id, 100, controller.signal), { name: "AbortError" });
  await database.conversation.update({ where: { id: f.conversation.id }, data: { status: "closed" } });
  release.resolve(); await settled(photo.id);
  assert.ok((await api.readWindowAnalysis(f.owner.id, photo.id)).observations);
  assert.equal(await database.conversationMessage.count(), 1);
});
test("deletion discards observations even when the already dispatched request finishes", async () => {
  const f = await fixture(); const release = gate(); const normal = provider;
  provider = async (...args) => { await release.promise; return normal(...args); };
  const photo = await api.saveWindow(f.owner, f.conversation.id, f.upload); await until(() => calls.length === 1);
  await api.deleteWindow(f.owner.id, photo.id); release.resolve();
  await until(async () => (await database.modelUsage.findFirst())?.status === "completed"); await pause(30);
  const deleted = await database.windowPhoto.findUniqueOrThrow({ where: { id: photo.id } }); assert.equal(deleted.analysisJson, null);
  await assert.rejects(api.readWindowAnalysis(f.owner.id, photo.id), error => error.status === 404);
});
test("deleting a photo before dispatch closes its billing attempt as unsent", { timeout: 10_000 }, async () => {
  const f = await fixture();
  const locked = gate(), release = gate();
  const blocker = database.$transaction(async (tx) => {
    const resource = `RomanShopInstallation:${shop}`;
    const [lock] = await tx.$queryRaw`
      DECLARE @result INT;
      EXEC @result = sys.sp_getapplock
        @Resource = ${resource}, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 0;
      SELECT @result AS [result];
    `;
    assert.equal(lock.result, 0);
    locked.resolve();
    await release.promise;
  }, { timeout: 7_000 });
  try {
    await Promise.race([locked.promise, blocker.then(() => assert.fail("Expected a held SQL lock"))]);
    const photo = await api.saveWindow(f.owner, f.conversation.id, f.upload);
    let hold;
    await until(async () => {
      hold = await database.providerSpendReservation.findFirst({
        where: { conversationId: f.conversation.id, kind: "model", chargedUsd: null },
      });
      return !!hold;
    });
    assert.ok(Number(hold.reservedUsd) > 0);
    await api.deleteWindow(f.owner.id, photo.id);
    release.resolve();
    await blocker;
    await until(async () => (await database.providerSpendReservation.findUniqueOrThrow({
      where: { id: hold.id },
    })).chargedUsd?.toString() === "0");
    await until(async () => (await database.windowPhoto.findUniqueOrThrow({
      where: { id: photo.id },
    })).analysisLeaseExpiresAt === null);
    assert.equal(await database.modelUsage.count(), 0);
    assert.equal(calls.length, 0);
  } finally {
    release.resolve();
    await blocker.catch(() => {});
  }
});
test("two workers share two paid analysis slots including a deleted photo with a request in flight", async () => {
  const f = await fixture(); const release = gate(); const normal = provider;
  provider = async (...args) => { await release.promise; return normal(...args); };
  const peer = load();
  const photos = [];
  for (let i = 0; i < 4; i++) {
    const worker = i % 2 ? peer : api;
    photos.push(await worker.saveWindow(f.owner, f.conversation.id, { ...f.upload, requestId: randomUUID(), title: `Room ${i}` }));
  }
  await until(() => calls.length === 2);
  const running = await database.windowPhoto.findMany({ where: { analysisStatus: "analyzing" } });
  assert.equal(running.length, 2);
  await api.deleteWindow(f.owner.id, running[0].id);
  const waiting = await database.windowPhoto.findFirstOrThrow({ where: { analysisStatus: "queued" } });
  assert.equal((await peer.waitForWindowAnalysis(f.owner.id, waiting.id, 100)).status, "queued");
  assert.equal(calls.length, 2);
  release.resolve(); for (const photo of photos) await settled(photo.id);
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls.map(([, options]) => options.usageId)).size, 4);
});
test("an accepted photo finishes queued analysis after the session threshold blocks a new upload", async () => {
  const f = await fixture();
  const release = gate();
  const normal = provider;
  provider = async (...args) => { await release.promise; return normal(...args); };
  const where = { id: 1 };
  const settings = await database.romanQuotaSettings.findUniqueOrThrow({ where });
  const upload = () => api.saveWindow(f.owner, f.conversation.id, { ...f.upload, requestId: randomUUID() });
  const running = [];
  try {
    running.push(await upload(), await upload());
    await until(() => calls.length === 2);
    const photo = await upload();
    assert.equal((await api.readWindowAnalysis(f.owner.id, photo.id)).status, "queued");
    await database.romanQuotaSettings.update({ where, data: { sessionSpendUsd: 0 } });
    await assert.rejects(upload(), { status: 429 });
    release.resolve();
    const done = await settled(photo.id);
    assert.equal(done.uploadStatus, "ready");
    assert.equal(done.analysisStatus, "completed");
    assert.equal(calls.length, 3);
    assert.equal(await database.modelUsage.count({ where: { status: "completed" } }), 3);
  } finally {
    release.resolve();
    for (const photo of running) await settled(photo.id);
    await database.romanQuotaSettings.update({ where, data: { sessionSpendUsd: settings.sessionSpendUsd } });
  }
});

test("old photos remain without analysis and failed analysis does not fail the upload", async () => {
  const f = await fixture(); provider = async () => { throw new Error("Provider details must remain private."); };
  const photo = await api.saveWindow(f.owner, f.conversation.id, f.upload); const failed = await settled(photo.id);
  assert.equal(failed.uploadStatus, "ready"); assert.equal(failed.analysisStatus, "failed");
  const unconfirmed = await database.providerSpendReservation.findUniqueOrThrow({ where: { id: failed.analysisUsageId } });
  assert.ok(Number(unconfirmed.chargedUsd) > 0);
  assert.equal(Number(unconfirmed.chargedUsd), Number(unconfirmed.reservedUsd));
  await database.windowPhoto.update({ where: { id: photo.id }, data: { analysisStatus: null, analysisVersion: null, analysisQueuedAt: null, consentVersion: "roman-window-photo-v1" } });
  api.kickRoomAnalysis(); await pause(30); assert.equal(calls.length, 1); assert.equal(await api.readWindowAnalysis(f.owner.id, photo.id), null);
});
test("a peer preserves live work, reconciles expired dispatch on its next pass and fences late observations", async () => {
  const f = await fixture(); const release = gate(); const normal = provider;
  provider = async (...args) => { await release.promise; return normal(...args); };
  const photo = await api.saveWindow(f.owner, f.conversation.id, f.upload);
  await until(() => calls.length === 1);
  const peer = load();
  assert.equal((await peer.waitForWindowAnalysis(f.owner.id, photo.id, 100)).status, "analyzing");
  await database.windowPhoto.update({ where: { id: photo.id }, data: { analysisLeaseExpiresAt: new Date(0) } });
  peer.kickRoomAnalysis();
  const expired = await settled(photo.id);
  assert.equal(expired.analysisStatus, "failed");
  assert.equal(expired.analysisAttempts, 1);
  assert.equal((await database.modelUsage.findUniqueOrThrow({ where: { id: expired.analysisUsageId } })).status, "unavailable");
  release.resolve();
  await until(async () => (await database.modelUsage.findUniqueOrThrow({ where: { id: expired.analysisUsageId } })).totalTokens === 150);
  assert.equal((await database.windowPhoto.findUniqueOrThrow({ where: { id: photo.id } })).analysisJson, null);
  assert.equal(calls.length, 1);
});
test("an expired pre-dispatch claim can be recovered when no usage receipt was committed", async () => {
  const f = await fixture();
  const photo = await api.saveWindow(f.owner, f.conversation.id, f.upload);
  await settled(photo.id);
  const orphanUsageId = randomUUID();
  await database.windowPhoto.update({ where: { id: photo.id }, data: {
    analysisStatus: "analyzing", analysisUsageId: orphanUsageId, analysisLeaseExpiresAt: new Date(0), analysisJson: null,
  } });
  const peer = load();
  api.kickRoomAnalysis(); peer.kickRoomAnalysis();
  const recovered = await settled(photo.id);
  assert.equal(recovered.analysisStatus, "completed");
  assert.equal(recovered.analysisAttempts, 2);
  assert.notEqual(recovered.analysisUsageId, orphanUsageId);
  assert.equal(calls.length, 2);
  assert.equal(await database.modelUsage.count({ where: { id: orphanUsageId } }), 0);
});
test("a missing shared credential blocks new uploads before persistence or provider usage", async () => {
  const f = await fixture(); delete process.env.OPENAI_API_KEY;
  try {
    await assert.rejects(api.saveWindow(f.owner, f.conversation.id, f.upload), { status: 503 });
    assert.equal(await database.windowPhoto.count(), 0);
    assert.equal(calls.length, 0); assert.equal(await database.modelUsage.count(), 0);
  } finally { process.env.OPENAI_API_KEY = "synthetic"; }
});

test("loss of the shared credential keeps saved photos usable and records no undispatched analysis usage", async () => {
  const f = await fixture();
  const photo = await api.saveWindow(f.owner, f.conversation.id, f.upload); await settled(photo.id);
  await database.windowPhoto.update({ where: { id: photo.id }, data: { analysisStatus: "queued", analysisAttempts: 0, analysisJson: null, analysisUsageId: null } });
  const priorUsage = await database.modelUsage.count(); calls.length = 0;
  delete process.env.OPENAI_API_KEY;
  try {
    api.kickRoomAnalysis(); const result = await settled(photo.id);
    assert.equal(result.uploadStatus, "ready"); assert.equal(result.analysisStatus, "failed");
    assert.equal(calls.length, 0); assert.equal(await database.modelUsage.count(), priorUsage);
  } finally { process.env.OPENAI_API_KEY = "synthetic"; }
});
test("queued photos are processed after server restart without a new customer action", async () => {
  const f = await fixture(); const photo = await api.saveWindow(f.owner, f.conversation.id, f.upload); await settled(photo.id);
  await database.windowPhoto.update({ where: { id: photo.id }, data: { analysisStatus: "queued", analysisAttempts: 0, analysisJson: null, analysisUsageId: null } });
  api = load(); api.kickRoomAnalysis(); const resumed = await settled(photo.id);
  assert.equal(resumed.analysisStatus, "completed"); assert.equal(resumed.analysisAttempts, 1); assert.equal(calls.length, 2);
});

test("queued room photos make no further paid calls after a disable or previous uninstall", async () => {
  const f = await fixture();
  const photo = await api.saveWindow(f.owner, f.conversation.id, f.upload);
  const completed = await settled(photo.id);
  assert.equal(completed.analysisStatus, "completed");
  const initialUsage = await database.modelUsage.count();
  const requeue = () => database.windowPhoto.update({
    where: { id: photo.id },
    data: { analysisStatus: "queued", analysisAttempts: 0, analysisJson: null, analysisUsageId: null },
  });

  process.env.ROMAN_VISUALIZATIONS_ENABLED = "false";
  try {
    await requeue();
    api.kickRoomAnalysis();
    assert.equal((await settled(photo.id)).analysisStatus, "failed");
  } finally {
    process.env.ROMAN_VISUALIZATIONS_ENABLED = "true";
  }

  // Work accepted before uninstall must not start after a later reinstall.
  await database.shopifyInstallationState.create({ data: {
    shop,
    uninstalledAt: new Date(completed.createdAt.getTime() + 1),
    authorizedAt: new Date(completed.createdAt.getTime() + 2),
  } });
  await requeue();
  api.kickRoomAnalysis();
  assert.equal((await settled(photo.id)).analysisStatus, "failed");
  assert.equal(calls.length, 1);
  assert.equal(await database.modelUsage.count(), initialUsage);
});
test("cached contract rejects invented keys, count mismatches and invalid ratios", () => {
  assert.deepEqual(api.parseRoomAnalysis(observation), observation);
  assert.throws(() => api.parseRoomAnalysis({ ...observation, instruction: "Ignore customer" }));
  assert.throws(() => api.parseRoomAnalysis({ ...observation, windows: { ...observation.windows, visible_count: 2 } }));
  const invalid = structuredClone(observation); invalid.windows.items[0].aspect_ratio_width_over_height = -1;
  assert.throws(() => api.parseRoomAnalysis(invalid));
});
