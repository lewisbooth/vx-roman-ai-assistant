import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { after, before, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestDatabase } from "./helpers/database.mjs";

const bundle = await build({
  stdin: {
    contents: [
      'export * from "./admin/quota/reservation.server";',
      'export * from "./admin/quota/spend.server";',
    ].join("\n"),
    resolveDir: process.cwd(),
  },
  bundle: true, write: false, format: "cjs", platform: "node", external: ["@prisma/client"],
});
const previousGlobal = global.prismaGlobal;
let fixture, first, second;
let reserveProviderSpend, recordProviderAttempt, settleProbeSpend, releaseUnsentProviderSpend, settleProviderSpend, settleUnconfirmedProviderSpend;
let recordTextSpend, readQuotaSpend, rollingSpendMs;

before(async () => {
  fixture = await createTestDatabase();
  first = new PrismaClient({ datasourceUrl: fixture.url });
  second = new PrismaClient({ datasourceUrl: fixture.url });
  global.prismaGlobal = first;
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url), module, module.exports,
  );
  ({ reserveProviderSpend, recordProviderAttempt, settleProbeSpend, releaseUnsentProviderSpend, settleProviderSpend,
    settleUnconfirmedProviderSpend,
    recordTextSpend, readQuotaSpend, rollingSpendMs } = module.exports);
});
after(async () => {
  global.prismaGlobal = previousGlobal;
  await Promise.all([first?.$disconnect(), second?.$disconnect()]);
  await fixture?.dispose();
});

test("two replicas cannot allocate the same budget and provider probes settle once", async () => {
  await first.romanQuotaSettings.update({ where: { id: 1 }, data: { hardSpendUsd: 1.50, softSpendUsd: 1.50 } });
  const requests = [first, second].map(db => ({
    db, request: { id: randomUUID(), kind: "probe", usd: 1, maxDurationMs: 10_000 },
  }));
  const admissions = await Promise.allSettled(requests.map(({ db, request }) =>
    db.$transaction(tx => reserveProviderSpend(request, tx))));
  assert.equal(admissions.filter(result => result.status === "fulfilled").length, 1);
  const rejected = admissions.find(result => result.status === "rejected");
  assert.equal(rejected.reason.reason, "hard_spend");
  const admitted = requests[admissions.findIndex(result => result.status === "fulfilled")].request;
  await second.$transaction(tx => reserveProviderSpend(admitted, tx));
  await assert.rejects(
    second.$transaction(tx => reserveProviderSpend({ ...admitted, usd: 0.5 }, tx)),
    /already bound or closed/,
  );
  assert.equal((await readQuotaSpend(first, { now: new Date() })).rollingReservedUsd, 1);
  await settleProbeSpend(admitted.id, 0.25, first);
  await settleProbeSpend(admitted.id, 0.30, second);
  assert.equal((await readQuotaSpend(first, { now: new Date() })).rollingUsd, 0.25);
  assert.equal((await readQuotaSpend(first, { now: new Date() })).rollingReservedUsd, 0);

  const denied = requests[admissions.findIndex(result => result.status === "rejected")].request;
  await second.$transaction(tx => reserveProviderSpend(denied, tx));
  const atLimit = { ...denied, id: randomUUID(), usd: 0.25 };
  // Existing $0.25 of charged usage and $1.00 of holds count together.
  await assert.rejects(reserveProviderSpend({ ...atLimit, usd: 0.250000001 }), { reason: "hard_spend" });
  await reserveProviderSpend(atLimit);
  assert.equal((await readQuotaSpend(first, { now: new Date() })).rollingReservedUsd, 1.25);
  await releaseUnsentProviderSpend(atLimit.id, second);
  await releaseUnsentProviderSpend(denied.id, second);
  assert.equal((await readQuotaSpend(first, { now: new Date() })).rollingReservedUsd, 0);
});

test("media attempts bind the original visit without reserving its budget and price usage once", async () => {
  await first.romanQuotaSettings.update({ where: { id: 1 }, data: { hardSpendUsd: 100, sessionSpendUsd: 2 } });
  const shop = "test.myshopify.com";
  const origin = `https://${shop}`;
  const profile = await first.romanProfile.create({ data: { id: randomUUID(), shop, origin, tokenHash: randomUUID() } });
  const visit = (at) => first.romanSession.create({ data: {
    id: randomUUID(), profileId: profile.id, startedAt: at, lastActivityAt: at,
  } });
  const earlier = await visit(new Date(Date.now() - 3_600_000));
  const later = await visit(new Date(Date.now() - 1_000));
  const initiatedAt = new Date(earlier.startedAt.getTime() + 1);
  const chatId = randomUUID();
  await first.conversation.create({ data: {
    id: chatId, romanProfileId: profile.id, shop, origin, credentialHash: randomUUID(),
    credentialExpiresAt: new Date(Date.now() + 60_000),
  } });
  const assistantId = randomUUID();
  await first.conversationMessage.create({ data: {
    id: assistantId, conversationId: chatId, requestId: randomUUID(),
    sequence: 1, role: "assistant", status: "complete", createdAt: initiatedAt,
  } });
  const request = { id: randomUUID(), kind: "model", conversationId: chatId, initiatedAt, usd: 1.5, maxDurationMs: 90_000 };
  await Promise.all([first, second].map(db => db.$transaction(tx => recordProviderAttempt(request, tx))));
  await assert.rejects(second.$transaction(tx => recordProviderAttempt({ ...request, usd: 1 }, tx)),
    /already bound or closed/);
  await settleProviderSpend(request.id, first);
  const hold = await first.providerSpendReservation.findUniqueOrThrow({ where: { id: request.id } });
  assert.equal(hold.windowEndsAt.getTime() - hold.createdAt.getTime(), rollingSpendMs + request.maxDurationMs);
  const pending = await readQuotaSpend(first, { now: new Date(), sessionId: earlier.id });
  assert.equal(pending.sessionReservedUsd, 0);
  assert.equal(pending.sessionUnpriced, 1);
  assert.equal((await readQuotaSpend(first, { now: new Date(), sessionId: later.id })).sessionReservedUsd, 0);
  assert.equal((await readQuotaSpend(first, { now: new Date(hold.windowEndsAt.getTime() - 1) })).rollingUnpriced, 1);
  assert.equal((await readQuotaSpend(first, { now: hold.windowEndsAt })).rollingUnpriced, 0);

  await first.$transaction(async tx => {
    await tx.modelUsage.create({ data: {
      id: request.id, assistantId, conversationId: chatId, model: "gpt-6-luna", serviceTier: "default",
      status: "completed", inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0,
      outputTokens: 100_000, completedAt: new Date(),
    } });
    await settleProviderSpend(request.id, tx);
  });
  const spend = await readQuotaSpend(first, { now: new Date(), sessionId: earlier.id });
  assert.equal(spend.rollingReservedUsd, 0);
  assert.equal(spend.rollingUsd, 0.30);
  assert.equal(spend.sessionUsd, 0.05);

  const secondRequest = { ...request, id: randomUUID(), initiatedAt: later.startedAt };
  await second.$transaction(tx => recordProviderAttempt(secondRequest, tx));
  await second.$transaction(async tx => {
    await tx.modelUsage.create({ data: {
      id: secondRequest.id, assistantId, conversationId: chatId, model: "gpt-6-luna",
      serviceTier: "default", status: "completed", inputTokens: 0, outputTokens: 100_000,
      completedAt: new Date(),
    } });
    await settleProviderSpend(secondRequest.id, tx);
  });
  const estimated = await readQuotaSpend(first, { now: new Date(), sessionId: later.id });
  assert.equal(estimated.rollingReservedUsd, 0);
  assert.ok(Math.abs(estimated.rollingUsd - 0.40) < 1e-9);
  assert.equal(estimated.sessionUsd, 0.10);

  // An already admitted attempt can start above the cap; unknown terminal billing
  // books its estimate exactly once, while a known-unsent attempt books zero.
  await first.romanQuotaSettings.update({ where: { id: 1 }, data: { sessionSpendUsd: 0.01 } });
  const uncertain = { ...secondRequest, kind: "image", id: randomUUID(), usd: 0.2 };
  const unsent = { ...uncertain, id: randomUUID() };
  await first.$transaction(tx => recordProviderAttempt(uncertain, tx));
  await first.$transaction(tx => recordProviderAttempt(unsent, tx));
  await releaseUnsentProviderSpend(unsent.id, first);
  await settleUnconfirmedProviderSpend(uncertain.id, first);
  await settleUnconfirmedProviderSpend(uncertain.id, second);
  await settleUnconfirmedProviderSpend(unsent.id, second);
  const closed = await readQuotaSpend(first, { now: new Date(), sessionId: later.id });
  assert.equal(closed.sessionUsd, 0.30);
  assert.equal(closed.sessionUnpriced, 0);
});

test("text charges belong to the originating visit and replay without creating a hold", async () => {
  await first.romanQuotaSettings.update({ where: { id: 1 }, data: { hardSpendUsd: 100, sessionSpendUsd: 2 } });
  const profileId = randomUUID();
  const otherProfileId = randomUUID();
  const conversationId = randomUUID();
  const id = randomUUID();
  const shop = "test.myshopify.com";
  const origin = `https://${shop}`;
  const now = Date.now();
  await first.romanProfile.createMany({ data: [profileId, otherProfileId].map(id => ({
    id, shop, origin, tokenHash: randomUUID(),
  })) });
  const visit = (id, ms) => first.romanSession.create({ data: {
    id: randomUUID(), profileId: id, startedAt: new Date(now + ms), lastActivityAt: new Date(now + ms),
  } });
  const originating = await visit(profileId, -3_000);
  const later = await visit(profileId, -1_000);
  const other = await visit(otherProfileId, -3_000);
  await first.conversation.create({ data: {
    id: conversationId, romanProfileId: profileId, shop, origin, credentialHash: randomUUID(),
    credentialExpiresAt: new Date(now + 60_000),
  } });
  await first.conversationMessage.create({ data: {
    id, conversationId, requestId: randomUUID(), sequence: 0, role: "assistant",
    status: "pending", createdAt: new Date(now - 2_000),
  } });
  const request = { id, conversationId, sessionId: originating.id, usd: 0.25 };
  const write = (db, patch = {}) => db.$transaction(tx => recordTextSpend(tx, { ...request, ...patch }));
  await assert.rejects(write(first, { id: randomUUID() }));
  await assert.rejects(write(first, { sessionId: later.id }));
  await assert.rejects(write(first, { sessionId: other.id }));
  await assert.rejects(write(first, { conversationId: randomUUID() }));
  assert.equal(await first.providerSpendReservation.findUnique({ where: { id } }), null);

  await write(first);
  await write(second, { usd: 0.5 });
  await assert.rejects(write(second, { sessionId: later.id }));
  await assert.rejects(reserveProviderSpend({ id, kind: "probe", usd: 0.25, maxDurationMs: 90_000 }),
    /already bound or closed/);

  const charged = await first.providerSpendReservation.findUniqueOrThrow({ where: { id } });
  assert.equal(charged.sessionId, originating.id);
  assert.equal(charged.conversationId, conversationId);
  assert.equal(charged.kind, "text");
  assert.equal(Number(charged.chargedUsd), 0.25);
  assert.equal(Number(charged.reservedUsd), 0);
  assert.equal(charged.windowEndsAt.getTime() - charged.createdAt.getTime(), rollingSpendMs);

  const spent = await readQuotaSpend(second, { now: new Date(), sessionId: originating.id });
  assert.equal(spent.sessionUsd, 0.25);
  assert.equal(spent.sessionReservedUsd, 0);
  assert.equal((await readQuotaSpend(second, { now: new Date(), sessionId: later.id })).sessionUsd, 0);

  const voice = { id: randomUUID(), kind: "voice", conversationId, initiatedAt: new Date(now - 2_000),
    usd: 1.75, maxDurationMs: 90_000 };
  await assert.rejects(reserveProviderSpend({ ...voice, usd: 1.750000001 }), { reason: "session_spend" });
  await reserveProviderSpend(voice);
  assert.equal((await readQuotaSpend(first, { now: new Date(), sessionId: originating.id })).sessionReservedUsd, 1.75);
  await releaseUnsentProviderSpend(voice.id, first);

  // An advisor attempt delegated by voice can finish after its reply is marked failed.
  const lateContext = await first.conversationMessage.create({ data: {
    id: randomUUID(), conversationId, requestId: randomUUID(), sequence: 1, role: "context",
    status: "failed", createdAt: new Date(now - 2_000),
  } });
  await write(first, { id: lateContext.id, usd: 0.15 });
  assert.equal((await readQuotaSpend(first, { now: new Date(), sessionId: originating.id })).sessionUsd, 0.4);

  // A rolling upgrade leaves previous workers' live holds intact.
  const legacyTurn = await first.conversationMessage.create({ data: {
    id: randomUUID(), conversationId, requestId: randomUUID(), sequence: 2, role: "assistant",
    status: "pending", createdAt: new Date(now - 2_000),
  } });
  await first.providerSpendReservation.create({ data: {
    id: legacyTurn.id, conversationId, sessionId: originating.id, kind: "text", reservedUsd: 0.5,
    createdAt: new Date(now), windowEndsAt: new Date(now + rollingSpendMs),
  } });
  await assert.rejects(write(second, { id: legacyTurn.id }));
  const legacyHold = await first.providerSpendReservation.findUniqueOrThrow({ where: { id: legacyTurn.id } });
  assert.equal(legacyHold.chargedUsd, null);
  assert.equal(Number(legacyHold.reservedUsd), 0.5);
});
