import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { migrateTestDatabase } from "./helpers/database.mjs";

const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: ["admin/usage/repository.server.ts"],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["@prisma/client"],
});
let directory, database, repository, conversationId, assistantId, voiceId;
const previousGlobal = global.prismaGlobal;
before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "roman-usage-"));
  const databaseUrl = `file:${path.join(directory, "test.sqlite").replaceAll("\\", "/")}`;
  await migrateTestDatabase(databaseUrl);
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
  if (directory) await rm(directory, { recursive: true, force: true });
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
