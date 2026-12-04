import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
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
const module = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
  createRequire(import.meta.url), module, module.exports,
);
const { reserveProviderSpend, settleProbeSpend, releaseUnsentProviderSpend, settleProviderSpend, readQuotaSpend, rollingSpendMs } = module.exports;
let fixture, first, second;

before(async () => {
  fixture = await createTestDatabase();
  first = new PrismaClient({ datasourceUrl: fixture.url });
  second = new PrismaClient({ datasourceUrl: fixture.url });
});
after(async () => {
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
  assert.equal((await readQuotaSpend(first, { now: new Date() })).rollingReservedUsd, 1);
  await settleProbeSpend(admitted.id, 0.25, first);
  await settleProbeSpend(admitted.id, 0.30, second);
  assert.equal((await readQuotaSpend(first, { now: new Date() })).rollingUsd, 0.25);
  assert.equal((await readQuotaSpend(first, { now: new Date() })).rollingReservedUsd, 0);

  const denied = requests[admissions.findIndex(result => result.status === "rejected")].request;
  await second.$transaction(tx => reserveProviderSpend(denied, tx));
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
