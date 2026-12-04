import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestDatabase } from "./helpers/database.mjs";

const shop = "hd-dev-multi.myshopify.com";
const origin = "https://hd-dev-multi.myshopify.com";
const otherShop = "hd-dev-single.myshopify.com";
const otherOrigin = "https://hd-dev-single.myshopify.com";
const previousGlobal = global.prismaGlobal;
const minute = 60_000;
let fixture;
let database;
let policy;

before(async () => {
  fixture = await createTestDatabase();
  database = new PrismaClient({ datasourceUrl: fixture.url });
  global.prismaGlobal = database;
  const bundle = await build({
    entryPoints: ["admin/quota/repository.server.ts"],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["@prisma/client"],
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url), module, module.exports,
  );
  policy = module.exports;
});

after(async () => {
  global.prismaGlobal = previousGlobal;
  await database?.$disconnect();
  await fixture?.dispose();
});

const token = () => randomBytes(32).toString("base64url");
const afterMs = (date, offset) => new Date(date.getTime() + offset);

function admit(sessionToken, now, shopName = shop, storefront = origin) {
  return database.$transaction((tx) => policy.admitRomanSession(tx, shopName, storefront, sessionToken, now));
}

function startTurn(conversationId, now) {
  return database.$transaction((tx) => policy.assertTurnQuota(tx, conversationId, now));
}

async function setLimits(now, overrides) {
  const { settings } = await policy.readQuotaDashboard(now);
  return policy.updateQuotaSettings({
    ...settings, sessionsPerHour: 200, softSpendUsd: 1000, hardSpendUsd: 1100, sessionSpendUsd: 10,
    ...overrides,
  });
}

function chat(romanProfileId, now) {
  return database.conversation.create({ data: {
    id: randomUUID(), romanProfileId, shop, origin, credentialHash: randomBytes(32).toString("hex"),
    credentialExpiresAt: afterMs(now, 7 * 24 * 60 * minute), createdAt: now,
  } });
}

async function imageCharge(conversationId, sessionId, now, costUsd) {
  await database.providerSpendReservation.create({ data: {
    id: randomUUID(), kind: "image", conversationId, sessionId,
    reservedUsd: costUsd, chargedUsd: costUsd, createdAt: now,
    windowEndsAt: afterMs(now, 24 * 60 * minute),
  } });
}

test("fresh settings enforce the defaults and concurrent changes cannot overwrite each other", async () => {
  const { settings } = await policy.readQuotaDashboard();
  assert.equal(settings.sessionsPerHour, 200);
  assert.equal(settings.softSpendUsd, 1000);
  assert.equal(settings.hardSpendUsd, 1100);
  assert.equal(settings.sessionSpendUsd, 10);
  for (const invalid of [
    { sessionsPerHour: -1 }, { sessionsPerHour: 1.5 }, { sessionSpendUsd: -1 },
    { sessionSpendUsd: 1.001 }, { softSpendUsd: 1101 }, { hardSpendUsd: Infinity },
  ]) {
    await assert.rejects(policy.updateQuotaSettings({ ...settings, ...invalid }), { status: 400 });
  }
  const changes = await Promise.allSettled([15, 25].map((limit) =>
    policy.updateQuotaSettings({ ...settings, sessionSpendUsd: limit })));
  const saved = changes.filter((change) => change.status === "fulfilled");
  assert.equal(saved.length, 1);
  assert.equal(changes.find((change) => change.status === "rejected").reason.status, 409);
  const dashboard = await policy.readQuotaDashboard();
  assert.equal(dashboard.settings.sessionSpendUsd, saved[0].value.sessionSpendUsd);
  assert.equal(dashboard.settings.revision, settings.revision + 1);
});

test("parallel retries share one admission and the last global slot has one winner across shops", async () => {
  const now = new Date("2030-01-02T10:15:00.000Z");
  await setLimits(now, { sessionsPerHour: 2 });
  const existingToken = token();
  const retries = await Promise.all([admit(existingToken, now), admit(existingToken, now)]);
  assert.deepEqual(retries[0], retries[1]);
  await assert.rejects(admit(existingToken, now, otherShop, otherOrigin), { status: 401 });
  await assert.rejects(admit(existingToken, now, shop, "https://example.org"), { status: 401 });
  await assert.rejects(database.$transaction(async (tx) => {
    await policy.admitRomanSession(tx, shop, origin, token(), now);
    throw new Error("Simulated chat creation failure");
  }), /Simulated chat creation failure/);
  const finalSlot = await Promise.allSettled([admit(token(), now), admit(token(), now, otherShop, otherOrigin)]);
  assert.equal(finalSlot.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(finalSlot.find((result) => result.status === "rejected").reason.reason, "hourly_sessions");
  assert.deepEqual(await admit(existingToken, now), retries[0]);
  assert.equal((await policy.readQuotaDashboard(now)).sessionsLastHour, 2);
});

test("hourly admissions protect an installed shop's share while preserving the global ceiling", async () => {
  const now = new Date("2030-01-03T10:15:00.000Z");
  await setLimits(now, { sessionsPerHour: 10 });
  const installation = await database.session.create({
    data: {
      id: "offline_" + otherShop, shop: otherShop, state: "", scope: "write_app_proxy",
      accessToken: "synthetic-test-token",
    },
  });
  try {
    const original = token();
    const existing = await admit(original, now);
    for (let index = 1; index < 9; index++) await admit(token(), now);
    await assert.rejects(admit(token(), now), { reason: "hourly_sessions" });
    await admit(token(), now, otherShop, otherOrigin);
    assert.equal((await policy.readQuotaDashboard(now)).sessionsLastHour, 10);
    await assert.rejects(admit(token(), now, otherShop, otherOrigin), { reason: "hourly_sessions" });
    assert.deepEqual(await admit(original, now), existing);
  } finally {
    await database.session.delete({ where: { id: installation.id } });
  }
});

test("a saturated rolling hour frees capacity exactly sixty minutes after the oldest admission", async () => {
  const now = new Date("2030-01-04T10:17:34.600Z");
  await setLimits(now, { sessionsPerHour: 1 });
  const firstToken = token();
  const first = await admit(firstToken, now);
  const justBefore = afterMs(now, 60 * minute - 1);
  await assert.rejects(admit(firstToken, justBefore), { status: 429, reason: "hourly_sessions" });
  assert.equal((await policy.readQuotaDashboard(justBefore)).sessionsLastHour, 1);
  const boundary = afterMs(now, 60 * minute);
  assert.equal((await policy.readQuotaDashboard(boundary)).sessionsLastHour, 0);
  const renewed = await admit(firstToken, boundary);
  assert.equal(renewed.profileId, first.profileId);
  assert.notEqual(renewed.sessionId, first.sessionId);
  assert.equal((await policy.readQuotaDashboard(boundary)).sessionsLastHour, 1);
});

test("zero limits can suspend fresh admissions or additional turns before any spend is recorded", async () => {
  const now = new Date("2030-01-05T10:00:00.000Z");
  await setLimits(now, { sessionsPerHour: 0 });
  await assert.rejects(admit(token(), now), { reason: "hourly_sessions" });
  await setLimits(now, { softSpendUsd: 0 });
  await assert.rejects(admit(token(), now), { reason: "soft_spend" });
  await setLimits(now, {});
  const { profileId } = await admit(token(), now);
  const conversation = await chat(profileId, now);
  await setLimits(now, { sessionSpendUsd: 0 });
  await assert.rejects(startTurn(conversation.id, now), { reason: "session_spend" });
  await setLimits(now, { softSpendUsd: 0, hardSpendUsd: 0 });
  await assert.rejects(startTurn(conversation.id, now), { reason: "hard_spend" });
});

test("the same shopper's chats share a spend cap through End Chat and receive a new allowance after inactivity", async () => {
  const now = new Date("2030-01-06T10:07:00.000Z");
  await setLimits(now, { sessionSpendUsd: 1 });
  const shopper = token();
  const first = await admit(shopper, now);
  const firstChat = await chat(first.profileId, now);
  const spentAt = afterMs(now, minute);
  await imageCharge(firstChat.id, first.sessionId, spentAt, 0.75);
  await database.conversation.update({ where: { id: firstChat.id }, data: { status: "ended" } });
  const next = await admit(shopper, afterMs(now, 2 * minute));
  assert.deepEqual(first, next);
  const secondChat = await chat(next.profileId, afterMs(now, 2 * minute));
  await startTurn(secondChat.id, afterMs(now, 3 * minute));
  await imageCharge(secondChat.id, first.sessionId, afterMs(now, 4 * minute), 0.25);
  await assert.rejects(startTurn(secondChat.id, afterMs(now, 5 * minute)), { status: 429, reason: "session_spend" });
  const renewedAt = afterMs(now, 40 * minute);
  const renewed = await admit(shopper, renewedAt);
  assert.equal(renewed.profileId, first.profileId);
  assert.notEqual(renewed.sessionId, first.sessionId);
  await assert.rejects(database.$transaction((tx) =>
    policy.assertCurrentSpend(tx, firstChat.id, renewedAt, spentAt)), { status: 429, reason: "session_spend" });
  await startTurn(secondChat.id, renewedAt);
});

test("soft spend stops new sessions while hard spend stops existing turns, including exact thresholds", async () => {
  const now = new Date("2030-01-09T23:57:00.000Z");
  await setLimits(now, { softSpendUsd: 1, hardSpendUsd: 1.5 });
  const shopper = token();
  const existing = await admit(shopper, now);
  const conversation = await chat(existing.profileId, now);
  await imageCharge(conversation.id, existing.sessionId, afterMs(now, minute), 1);
  const soft = afterMs(now, 4 * minute);
  assert.equal((await policy.readQuotaDashboard(soft)).spendLast24HoursUsd, 1);
  await assert.rejects(admit(token(), soft, otherShop, otherOrigin), { status: 429, reason: "soft_spend" });
  assert.deepEqual(await admit(shopper, soft), existing);
  await startTurn(conversation.id, soft);
  await imageCharge(conversation.id, existing.sessionId, soft, 0.5);
  const hard = afterMs(now, 5 * minute);
  await assert.rejects(startTurn(conversation.id, hard), { status: 429, reason: "hard_spend" });
  // A receipt leaves the trailing window exactly one day after its timestamp.
  const rollover = new Date("2030-01-10T23:58:00.000Z");
  assert.equal((await policy.readQuotaDashboard(afterMs(rollover, -1))).spendLast24HoursUsd, 1.5);
  assert.equal((await policy.readQuotaDashboard(rollover)).spendLast24HoursUsd, 0.5);
  await admit(token(), rollover);
});

test("pending charges do not consume shopper admission budget, but recorded overspend does", async () => {
  const now = new Date("2030-01-13T12:00:00.000Z");
  await setLimits(now, { softSpendUsd: 1, hardSpendUsd: 1.5, sessionSpendUsd: 1 });
  const shopper = await admit(token(), now);
  const conversation = await chat(shopper.profileId, now);
  await imageCharge(conversation.id, shopper.sessionId, now, 0.98);
  const pending = await database.providerSpendReservation.create({ data: {
    id: randomUUID(), kind: "model", conversationId: conversation.id, sessionId: shopper.sessionId,
    reservedUsd: 0.5286, createdAt: now, windowEndsAt: afterMs(now, 24 * 60 * minute),
  } });
  await startTurn(conversation.id, afterMs(now, 1));
  await admit(token(), afterMs(now, 2), otherShop, otherOrigin);
  await database.providerSpendReservation.update({
    where: { id: pending.id }, data: { chargedUsd: 0.04 },
  });
  await assert.rejects(startTurn(conversation.id, afterMs(now, 3)), { status: 429, reason: "session_spend" });
  await assert.rejects(admit(token(), afterMs(now, 4), otherShop, otherOrigin), { status: 429, reason: "soft_spend" });
});
