import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { after, before, beforeEach, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestDatabase, createTestShopperProfile } from "./helpers/database.mjs";

const require = createRequire(import.meta.url);
const bundle = await build({
  stdin: {
    contents: 'export * from "./admin/usage/repository.server.ts";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["@prisma/client"],
});
let fixture, database, repository, conversationId, assistantId, voiceId;
const previousGlobal = global.prismaGlobal;
before(async () => {
  fixture = await createTestDatabase();
  const databaseUrl = fixture.url;
  database = new PrismaClient({
    datasourceUrl: databaseUrl,
  });
  global.prismaGlobal = database;
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    require,
    module,
    module.exports,
  );
  repository = module.exports;
});
beforeEach(async () => {
  await database.conversation.deleteMany();
  conversationId = randomUUID();
  assistantId = randomUUID();
  voiceId = randomUUID();
  await database.conversation.create({
    data: {
      id: conversationId,
      shop: "hd-dev-single.myshopify.com",
      origin: "https://hd-dev-single.myshopify.com",
      credentialHash: randomUUID(),
      credentialExpiresAt: new Date(Date.now() + 86400000),
      messages: {
        create: {
          id: assistantId,
          requestId: randomUUID(),
          role: "assistant",
          status: "pending",
          sequence: 0,
        },
      },
      voiceSessions: {
        create: {
          id: voiceId,
          clientId: randomUUID(),
          leaseExpiresAt: new Date(Date.now() + 45000),
        },
      },
    },
  });
});
after(async () => {
  await database?.$disconnect();
  await fixture?.dispose();
  global.prismaGlobal = previousGlobal;
});
const attempt = (extra = {}) => ({
  id: randomUUID(),
  model: "gpt-5.6-luna",
  serviceTier: null,
  status: "pending",
  inputTokens: null,
  cachedInputTokens: null,
  cacheWriteInputTokens: null,
  outputTokens: null,
  reasoningTokens: null,
  totalTokens: null,
  ...extra,
});
const complete = (usage, extra = {}) => ({
  ...usage,
  status: "completed",
  model: "gpt-5.6-luna-observed",
  serviceTier: "priority",
  inputTokens: 20,
  cachedInputTokens: 10,
  cacheWriteInputTokens: 3,
  outputTokens: 5,
  reasoningTokens: 2,
  totalTokens: 25,
  ...extra,
});
const record = (usage) =>
  repository.recordModelUsage(conversationId, assistantId, usage);

test("request UUIDs persist once, retain actual provider fields and cannot be downgraded", async () => {
  const usage = attempt();
  await record(usage);
  const pending = await database.modelUsage.findUniqueOrThrow({ where: { id: usage.id } });
  assert.equal(pending.completedAt, null);
  await record(usage);
  await record(complete(usage));
  await record(complete(usage, { totalTokens: 90 }));
  await record(usage);
  const rows = await database.modelUsage.findMany();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "completed");
  assert.equal(rows[0].model, "gpt-5.6-luna-observed");
  assert.equal(rows[0].serviceTier, "priority");
  assert.equal(rows[0].totalTokens, 25);
  assert.equal(rows[0].cachedInputTokens, 10);
  assert.equal(rows[0].cacheWriteInputTokens, 3);
  assert.equal(rows[0].reasoningTokens, 2);
  assert.equal(rows[0].createdAt.getTime(), pending.createdAt.getTime());
  assert.ok(rows[0].completedAt);
});

test("concurrent pending and terminal callbacks keep one immutable receipt", async () => {
  const usage = attempt();
  const firstReport = complete(usage);
  const laterReport = complete(usage, {
    model: "gpt-5.6-luna-other",
    serviceTier: "default",
    totalTokens: 28,
  });
  await Promise.all([
    record(usage), record(firstReport), record(usage), record(laterReport),
    record(firstReport), record(usage), record(laterReport), record(usage),
  ]);
  const receipt = await database.modelUsage.findUniqueOrThrow({ where: { id: usage.id } });
  assert.equal(receipt.status, "completed");
  assert.ok([firstReport.model, laterReport.model].includes(receipt.model));
  const winner = receipt.model === firstReport.model ? firstReport : laterReport;
  assert.equal(receipt.serviceTier, winner.serviceTier);
  assert.equal(receipt.totalTokens, winner.totalTokens);
  assert.ok(receipt.completedAt);
  await Promise.all([record(usage), record(firstReport), record(laterReport)]);
  assert.deepEqual(await database.modelUsage.findMany(), [receipt]);
});

test("independent replies insert batches concurrently into an empty receipt table", async () => {
  const lanes = Array.from({ length: 24 }, () => ({ id: randomUUID(), assistantId: randomUUID() }));
  const shop = "hd-dev-single.myshopify.com";
  const origin = "https://hd-dev-single.myshopify.com";
  const profileId = await createTestShopperProfile(database, shop, origin);
  const startedAt = new Date(Date.now() - 1_000);
  const session = await database.romanSession.create({
    data: { id: randomUUID(), profileId, startedAt, lastActivityAt: startedAt },
  });
  await database.conversation.createMany({ data: lanes.map(({ id }) => ({
    id, shop, origin, romanProfileId: profileId,
    credentialHash: randomUUID(), credentialExpiresAt: new Date(Date.now() + 86_400_000),
  })) });
  await database.conversationMessage.createMany({ data: lanes.map(({ id, assistantId }) => ({
    id: assistantId, conversationId: id, requestId: randomUUID(), role: "assistant", status: "pending", sequence: 0,
  })) });
  assert.equal(await database.modelUsage.count(), 0);

  const createdAt = new Date();
  const completedAt = new Date(createdAt.getTime() + 10);
  await Promise.all(lanes.map(lane => repository.recordReplyModelUsage(lane.id, lane.assistantId, session.id,
    Array.from({ length: 3 }, () => ({ usage: complete(attempt()), createdAt, completedAt })), 0.25)));
  const counts = await database.modelUsage.groupBy({ by: ["conversationId", "assistantId", "status"], _count: true });
  assert.equal(counts.length, lanes.length);
  const owners = new Map(lanes.map(lane => [lane.id, lane.assistantId]));
  for (const row of counts) {
    assert.equal(row.assistantId, owners.get(row.conversationId));
    assert.equal(row.status, "completed");
    assert.equal(row._count, 3);
  }
  const ledger = await database.providerSpendReservation.findMany({ where: { sessionId: session.id } });
  assert.equal(ledger.length, lanes.length);
  for (const row of ledger) {
    assert.equal(row.id, owners.get(row.conversationId));
    assert.equal(row.kind, "text");
    assert.equal(Number(row.reservedUsd), 0);
    assert.equal(Number(row.chargedUsd), 0.25);
  }
});

test("a concurrent cross-owner UUID conflict cannot reassign a receipt", async () => {
  const otherAssistant = randomUUID();
  await database.conversationMessage.create({ data: {
    id: otherAssistant, conversationId, requestId: randomUUID(), role: "assistant", status: "pending", sequence: 1,
  } });
  const usage = complete(attempt());
  const owners = [assistantId, otherAssistant];
  const results = await Promise.allSettled(owners.map(owner =>
    repository.recordModelUsage(conversationId, owner, usage)));
  const accepted = results.findIndex(result => result.status === "fulfilled");
  assert.notEqual(accepted, -1);
  const refused = results[1 - accepted];
  assert.equal(refused.status, "rejected");
  assert.match(refused.reason.message, /owner/);
  const receipt = await database.modelUsage.findUniqueOrThrow({ where: { id: usage.id } });
  assert.equal(receipt.assistantId, owners[accepted]);
});

test("cancelled replies and ended conversations still accept their already incurred usage", async () => {
  const usage = attempt();
  await record(usage);
  await database.conversationMessage.update({
    where: { id: assistantId },
    data: { status: "failed", role: "context" },
  });
  await database.conversation.update({
    where: { id: conversationId },
    data: { status: "ended" },
  });
  await record(complete(usage, { status: "incomplete" }));
  assert.equal(
    (await database.modelUsage.findUnique({ where: { id: usage.id } }))
      .totalTokens,
    25,
  );
  assert.equal(
    (
      await database.conversationMessage.findUnique({
        where: { id: assistantId },
      })
    ).status,
    "failed",
  );
});

test("known zero, unavailable attempts and different tool rounds remain distinct", async () => {
  const first = attempt();
  const missing = attempt();
  const zero = attempt();
  await record(complete(first));
  await record({ ...missing, status: "unavailable" });
  await record(
    complete(zero, {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    }),
  );
  const rows = await database.modelUsage.findMany({
    orderBy: { createdAt: "asc" },
  });
  assert.equal(rows.length, 3);
  assert.equal(rows.find((r) => r.id === missing.id).totalTokens, null);
  assert.equal(rows.find((r) => r.id === zero.id).totalTokens, 0);
  assert.equal(
    rows
      .filter((r) => r.totalTokens !== null)
      .reduce((sum, r) => sum + r.totalTokens, 0),
    25,
  );
});

test("only a counted late report can refine an unavailable receipt", async () => {
  const usage = attempt({ status: "unavailable" });
  const get = () => database.modelUsage.findUniqueOrThrow({ where: { id: usage.id } });
  const late = (update) => repository.recordModelUsage(conversationId, assistantId, update, { settleUnavailable: true });
  await record(usage);
  const unavailable = await get();
  await record(complete(usage));
  await late({ ...usage, status: "failed" });
  assert.deepEqual(await get(), unavailable);

  await late(complete(usage));
  const settled = await get();
  assert.equal(settled.status, "completed");
  assert.equal(settled.totalTokens, 25);
  assert.deepEqual(settled.createdAt, unavailable.createdAt);
  await late(complete(usage, { totalTokens: 50 }));
  assert.deepEqual(await get(), settled);
});

test("a reply posts one charge to its original session atomically with immutable physical receipts", async () => {
  const turn = await database.conversationMessage.findUniqueOrThrow({
    where: { id: assistantId }, select: { createdAt: true },
  });
  const { shop, origin } = await database.conversation.findUniqueOrThrow({
    where: { id: conversationId }, select: { shop: true, origin: true },
  });
  const profileId = await createTestShopperProfile(database, shop, origin);
  const startedAt = new Date(turn.createdAt.getTime() - 1_000);
  const session = await database.romanSession.create({
    data: { id: randomUUID(), profileId, startedAt, lastActivityAt: startedAt },
  });
  await database.conversation.update({ where: { id: conversationId }, data: { romanProfileId: profileId } });
  const laterStart = new Date(turn.createdAt.getTime() + 10_000);
  const laterSession = await database.romanSession.create({
    data: { id: randomUUID(), profileId, startedAt: laterStart, lastActivityAt: laterStart },
  });
  const charge = () => database.providerSpendReservation.findUnique({ where: { id: assistantId } });
  await repository.recordReplyModelUsage(randomUUID(), assistantId, session.id, [], 0);
  assert.equal(await charge(), null);

  const first = attempt();
  await record(first);
  const existing = await database.modelUsage.findUniqueOrThrow({ where: { id: first.id } });
  const second = attempt({ status: "unavailable" });
  const createdAt = new Date(existing.createdAt.getTime() + 1_000);
  const completedAt = new Date(createdAt.getTime() + 1_000);
  const receipts = [
    { usage: complete(first), createdAt: existing.createdAt, completedAt },
    { usage: second, createdAt, completedAt },
  ];

  const otherAssistant = randomUUID();
  await database.conversationMessage.create({
    data: { id: otherAssistant, conversationId, requestId: randomUUID(), role: "assistant", status: "pending", sequence: 1 },
  });
  const foreign = complete(attempt());
  await repository.recordModelUsage(conversationId, otherAssistant, foreign);
  await assert.rejects(repository.recordReplyModelUsage(conversationId, assistantId, session.id, [
    ...receipts, { usage: foreign, createdAt, completedAt },
  ], 0.25), /owner/);
  assert.deepEqual(await database.modelUsage.findUniqueOrThrow({ where: { id: first.id } }), existing);
  assert.equal(await database.modelUsage.findUnique({ where: { id: second.id } }), null);
  assert.equal(await charge(), null);

  await assert.rejects(repository.recordReplyModelUsage(conversationId, assistantId, session.id, receipts, -1), /Invalid provider spend/);
  assert.deepEqual(await database.modelUsage.findUniqueOrThrow({ where: { id: first.id } }), existing);
  assert.equal(await database.modelUsage.findUnique({ where: { id: second.id } }), null);
  assert.equal(await charge(), null);
  await assert.rejects(repository.recordReplyModelUsage(conversationId, assistantId, laterSession.id, receipts, 0.25));
  assert.deepEqual(await database.modelUsage.findUniqueOrThrow({ where: { id: first.id } }), existing);
  assert.equal(await database.modelUsage.findUnique({ where: { id: second.id } }), null);
  assert.equal(await charge(), null);

  await repository.recordReplyModelUsage(conversationId, assistantId, session.id, receipts, 0.25);
  const read = () => database.modelUsage.findMany({ where: { assistantId }, orderBy: { createdAt: "asc" } });
  const settled = await read();
  assert.deepEqual(settled.map((row) => [row.id, row.status, row.createdAt, row.completedAt, row.totalTokens]), [
    [first.id, "completed", existing.createdAt, completedAt, 25],
    [second.id, "unavailable", createdAt, completedAt, null],
  ]);
  const completedCharge = await charge();
  assert.equal(completedCharge.kind, "text");
  assert.equal(completedCharge.sessionId, session.id);
  assert.equal(Number(completedCharge.reservedUsd), 0);
  assert.equal(Number(completedCharge.chargedUsd), 0.25);
  await repository.recordReplyModelUsage(conversationId, assistantId, session.id, [
    { ...receipts[0], usage: complete(first, { totalTokens: 90 }) }, receipts[1],
  ], 0.75);
  assert.deepEqual(await read(), settled);
  assert.deepEqual(await charge(), completedCharge);

  const neverSent = randomUUID();
  await database.conversationMessage.create({
    data: { id: neverSent, conversationId, requestId: randomUUID(), role: "assistant", status: "pending", sequence: 2 },
  });
  await database.conversationMessage.update({ where: { id: neverSent }, data: { status: "failed" } });
  await repository.recordReplyModelUsage(conversationId, neverSent, session.id, [], 0);
  assert.equal(await database.providerSpendReservation.findUnique({ where: { id: neverSent } }), null);
  assert.equal(await database.modelUsage.count({ where: { assistantId: neverSent } }), 0);
});

test("model usage is scoped to its conversation and assistant, including UUID replays", async () => {
  const usage = attempt();
  await record(usage);
  const otherAssistant = randomUUID();
  await database.conversationMessage.create({
    data: {
      id: otherAssistant,
      conversationId,
      requestId: randomUUID(),
      role: "assistant",
      status: "pending",
      sequence: 1,
    },
  });
  await assert.rejects(
    repository.recordModelUsage(randomUUID(), assistantId, complete(usage)),
    /owner/,
  );
  await assert.rejects(
    repository.recordModelUsage(
      conversationId,
      otherAssistant,
      complete(usage),
    ),
    /owner/,
  );
  assert.equal((await database.modelUsage.findUniqueOrThrow({
    where: { id: usage.id },
  })).status, "pending");
  await record(complete(usage));
  await assert.rejects(
    repository.recordModelUsage(conversationId, otherAssistant, complete(usage)),
    /owner/,
  );
  await database.conversationMessage.update({
    where: { id: otherAssistant },
    data: { role: "user" },
  });
  await assert.rejects(
    repository.recordModelUsage(conversationId, otherAssistant, attempt()),
    /owner/,
  );
  await database.conversationMessage.update({
    where: { id: assistantId },
    data: { role: "user" },
  });
  await assert.rejects(record(complete(usage)), /owner/);
  assert.equal(await database.modelUsage.count(), 1);
});

test("invalid provider counts and unbounded metadata cannot enter usage records", async () => {
  for (const extra of [
    { inputTokens: -1 },
    { outputTokens: NaN },
    { totalTokens: 2 ** 31 },
    { inputTokens: 1.5 },
    { model: "private\nmetadata" },
    { serviceTier: "x".repeat(500) },
  ])
    await assert.rejects(
      record(complete(attempt(), extra)),
      /Invalid model usage/,
    );
  await assert.rejects(
    record(complete(attempt(), { cachedInputTokens: 21 })),
    /Invalid model usage/,
  );
  await assert.rejects(
    record(complete(attempt(), { reasoningTokens: 6 })),
    /Invalid model usage/,
  );
  for (const cacheWriteInputTokens of [-1, NaN, 11, 2 ** 31])
    await assert.rejects(
      record(complete(attempt(), { cacheWriteInputTokens })),
      /Invalid model usage/,
    );
  assert.equal(await database.modelUsage.count(), 0);
});

test("missing historical cache-write counts remain unknown instead of becoming zero", async () => {
  const usage = complete(attempt());
  const historical = { ...usage };
  delete historical.cacheWriteInputTokens;
  await database.modelUsage.create({
    data: { ...historical, conversationId, assistantId },
  });
  const row = await database.modelUsage.findUnique({ where: { id: usage.id } });
  assert.equal(row.cacheWriteInputTokens, null);
  assert.equal(row.inputTokens, 20);
  assert.equal(row.totalTokens, 25);
  const missing = complete(attempt(), { cacheWriteInputTokens: null });
  await record(missing);
  assert.equal(
    (await database.modelUsage.findUnique({ where: { id: missing.id } }))
      .cacheWriteInputTokens,
    null,
  );
});

test("voice records keep final cumulative seconds once, including a real zero", async () => {
  await database.voiceSession.update({
    where: { id: voiceId },
    data: { status: "closed" },
  });
  await repository.recordVoiceUsage(conversationId, voiceId, {
    model: "gpt-live-1",
    seconds: null,
  });
  assert.equal(
    (await database.voiceSession.findUnique({ where: { id: voiceId } }))
      .usageSeconds,
    null,
  );
  await repository.recordVoiceUsage(conversationId, voiceId, {
    model: "gpt-live-1",
    seconds: 0,
  });
  await repository.recordVoiceUsage(conversationId, voiceId, {
    model: "gpt-live-1",
    seconds: 12.5,
  });
  await repository.recordVoiceUsage(conversationId, voiceId, {
    model: "gpt-live-1",
    seconds: null,
  });
  const row = await database.voiceSession.findUnique({
    where: { id: voiceId },
  });
  assert.equal(row.usageSeconds, 0);
  assert.equal(row.usageActiveSeconds, null);
  assert.equal(row.usagePausedSeconds, null);
  assert.equal(row.model, "gpt-live-1");
});

test("final Live active and standby seconds are stored together and never overwritten by a replay", async () => {
  const usage = {
    model: "gpt-live-1.1",
    seconds: 80,
    activeSeconds: 60,
    pausedSeconds: 20,
  };
  await repository.recordVoiceUsage(conversationId, voiceId, usage);
  await repository.recordVoiceUsage(conversationId, voiceId, {
    ...usage,
    seconds: 20,
    activeSeconds: 20,
    pausedSeconds: 0,
  });
  const row = await database.voiceSession.findUnique({
    where: { id: voiceId },
    select: {
      model: true,
      usageSeconds: true,
      usageActiveSeconds: true,
      usagePausedSeconds: true,
    },
  });
  assert.deepEqual(row, {
    model: "gpt-live-1.1",
    usageSeconds: 80,
    usageActiveSeconds: 60,
    usagePausedSeconds: 20,
  });
});

test("Live billing splits require both valid parts and the reported total", async () => {
  const usage = { model: "gpt-live-1.1", seconds: 10 };
  for (const split of [
    { activeSeconds: 10 },
    { pausedSeconds: 0 },
    { activeSeconds: 10, pausedSeconds: 1 },
    { activeSeconds: 9.5, pausedSeconds: 0.5 },
    { activeSeconds: -1, pausedSeconds: 11 },
    { activeSeconds: 10, pausedSeconds: Infinity },
    { seconds: null, activeSeconds: 10, pausedSeconds: 0 },
  ])
    await assert.rejects(
      repository.recordVoiceUsage(conversationId, voiceId, { ...usage, ...split }),
      /Invalid voice usage/,
    );
  await repository.recordVoiceUsage(conversationId, voiceId, {
    ...usage,
    seconds: 0,
    activeSeconds: 0,
    pausedSeconds: 0,
  });
  const row = await database.voiceSession.findUnique({ where: { id: voiceId } });
  assert.equal(row.usageSeconds, 0);
  assert.equal(row.usageActiveSeconds, 0);
  assert.equal(row.usagePausedSeconds, 0);
});

test("voice duration rejects invalid numbers and other conversation identities", async () => {
  for (const seconds of [-1, NaN, Infinity, "20", Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(
      repository.recordVoiceUsage(conversationId, voiceId, {
        model: "gpt-live-1",
        seconds,
      }),
      /Invalid voice usage/,
    );
  await assert.rejects(
    repository.recordVoiceUsage(randomUUID(), voiceId, {
      model: "gpt-live-1",
      seconds: 10,
    }),
    /owner/,
  );
  await repository.recordVoiceUsage(conversationId, voiceId, {
    model: "gpt-live-1",
    seconds: 10.125,
  });
  assert.equal(
    (await database.voiceSession.findUnique({ where: { id: voiceId } }))
      .usageSeconds,
    10.125,
  );
});

test("rows without provider reports have unknown usage, and conversation deletion owns usage cleanup", async () => {
  const voice = await database.voiceSession.findUnique({
    where: { id: voiceId },
  });
  assert.equal(voice.model, null);
  assert.equal(voice.usageSeconds, null);
  assert.equal(await database.modelUsage.count(), 0);
  await record(complete(attempt()));
  await database.conversation.delete({ where: { id: conversationId } });
  assert.equal(await database.modelUsage.count(), 0);
});
