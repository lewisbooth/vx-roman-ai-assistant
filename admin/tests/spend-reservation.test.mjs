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
let fixture, first, second, api;
let reserveProviderSpend, settleProbeSpend, releaseUnsentProviderSpend, settleProviderSpend, readQuotaSpend, rollingSpendMs;

before(async () => {
  fixture = await createTestDatabase();
  first = new PrismaClient({ datasourceUrl: fixture.url });
  second = new PrismaClient({ datasourceUrl: fixture.url });
  global.prismaGlobal = first;
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url), module, module.exports,
  );
  api = module.exports;
  ({ reserveProviderSpend, settleProbeSpend, releaseUnsentProviderSpend, settleProviderSpend, readQuotaSpend, rollingSpendMs } = api);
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

test("missing usage retains the original visit's hold and priced usage is charged only once", async () => {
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
  await first.$transaction(tx => reserveProviderSpend(request, tx));
  await assert.rejects(second.$transaction(tx => reserveProviderSpend({ ...request, id: randomUUID() }, tx)),
    error => error.reason === "session_spend");
  await settleProviderSpend(request.id, first);
  const hold = await first.providerSpendReservation.findUniqueOrThrow({ where: { id: request.id } });
  assert.equal(hold.windowEndsAt.getTime() - hold.createdAt.getTime(), rollingSpendMs + request.maxDurationMs);
  assert.equal((await readQuotaSpend(first, { now: new Date(), sessionId: earlier.id })).sessionReservedUsd, 1.5);
  assert.equal((await readQuotaSpend(first, { now: new Date(), sessionId: later.id })).sessionReservedUsd, 0);
  assert.equal((await readQuotaSpend(first, { now: new Date(hold.windowEndsAt.getTime() - 1) })).rollingReservedUsd, 1.5);
  assert.equal((await readQuotaSpend(first, { now: hold.windowEndsAt })).rollingReservedUsd, 0);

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
  await second.$transaction(tx => reserveProviderSpend(secondRequest, tx));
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
});

test("one allowance grows by the delta, follows the originating visit and closes only once", async () => {
  await first.romanQuotaSettings.update({ where: { id: 1 }, data: { hardSpendUsd: 100, sessionSpendUsd: 2 } });
  const profileId = randomUUID();
  const conversationId = randomUUID();
  const id = randomUUID();
  const shop = "test.myshopify.com";
  const origin = `https://${shop}`;
  const now = Date.now();
  await first.romanProfile.create({ data: { id: profileId, shop, origin, tokenHash: randomUUID() } });
  const visit = (ms) => first.romanSession.create({ data: {
    id: randomUUID(), profileId, startedAt: new Date(now + ms), lastActivityAt: new Date(now + ms),
  } });
  const originating = await visit(-3_000);
  await first.conversation.create({ data: {
    id: conversationId, romanProfileId: profileId, shop, origin, credentialHash: randomUUID(),
    credentialExpiresAt: new Date(now + 60_000),
  } });
  await first.conversationMessage.create({ data: {
    id, conversationId, requestId: randomUUID(), sequence: 0, role: "assistant",
    status: "pending", createdAt: new Date(now - 2_000),
  } });
  const request = { id, conversationId, usd: 0.4, preferredUsd: 0.75, maxDurationMs: 90_000 };
  await assert.rejects(api.reserveTextSpend({ ...request, id: randomUUID() }), {
    status: 410, message: "Please start a new chat to continue with Roman.",
  });
  assert.deepEqual(await Promise.all([api.reserveTextSpend(request), api.reserveTextSpend(request)]), [0.75, 0.75]);
  await assert.rejects(reserveProviderSpend({ id, kind: "probe", usd: 0.75, maxDurationMs: 90_000 }),
    /already bound or closed/);
  await visit(-1_000);
  assert.equal(await api.reserveTextSpend({ ...request, usd: 1.8, preferredUsd: 2.25 }), 1.8);
  await assert.rejects(api.reserveTextSpend({ ...request, usd: 2.05, preferredUsd: 2.25 }), { reason: "session_spend" });
  const reserved = await first.providerSpendReservation.findUniqueOrThrow({ where: { id } });
  assert.equal(reserved.sessionId, originating.id);
  assert.equal(reserved.kind, "text");
  assert.equal(Number(reserved.reservedUsd), 1.8);

  await api.settleTextSpend(id, randomUUID(), 0.25);
  assert.equal((await first.providerSpendReservation.findUniqueOrThrow({ where: { id } })).chargedUsd, null);
  await api.settleTextSpend(id, conversationId, 0.25);
  await api.settleTextSpend(id, conversationId, 0.5, second);
  const spent = await readQuotaSpend(second, { now: new Date(), sessionId: originating.id });
  assert.equal(spent.sessionUsd, 0.25);
  assert.equal(spent.sessionReservedUsd, 0);
  await assert.rejects(api.reserveTextSpend(request), /already bound or closed/);
});
