import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { after, before, beforeEach, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestDatabase, createTestShopperProfile } from "./helpers/database.mjs";

const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: ["admin/voice/repository.server.ts"],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["@prisma/client"],
});
const projectionBundle = await build({
  entryPoints: ["shared/voice-transcript.ts"],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
});
let fixture;
let database;
let repository;
let conversationId;
let clock = Date.now();
let queryCapture;
const previousGlobal = global.prismaGlobal;
const clientId = randomUUID();
class Clock extends Date {
  constructor(...args) {
    super(...(args.length ? args : [clock]));
  }
  static now() {
    return clock;
  }
}

function load(source = bundle) {
  const module = { exports: {} };
  new Function(
    "require",
    "module",
    "exports",
    "Date",
    source.outputFiles[0].text,
  )(require, module, module.exports, Clock);
  return module.exports;
}

before(async () => {
  fixture = await createTestDatabase();
  const databaseUrl = fixture.url;
  database = new PrismaClient({
    datasourceUrl: databaseUrl,
    log: [{ emit: "event", level: "query" }],
  });
  database.$on("query", ({ query }) => queryCapture?.push(query));
  global.prismaGlobal = database;
});

beforeEach(async () => {
  await database.conversation.deleteMany();
  clock = Date.now();
  repository = load();
  conversationId = randomUUID();
  const shop = "hd-dev-single.myshopify.com";
  const origin = `https://${shop}`;
  const romanProfileId = await createTestShopperProfile(database, shop, origin);
  await database.conversation.create({
    data: {
      id: conversationId,
      shop,
      origin,
      romanProfileId,
      credentialHash: randomUUID(),
      credentialExpiresAt: new Date(clock + 86400000),
    },
  });
});

after(async () => {
  await database?.$disconnect();
  await fixture?.dispose();
  global.prismaGlobal = previousGlobal;
});

async function reserve(voiceId = randomUUID(), owner = clientId) {
  const result = await repository.reserveVoiceSession(conversationId, {
    voiceId,
    clientId: owner,
  });
  // Advance the fixture relative to the instant admission read from SQL.
  if (result.created) clock = result.session.createdAt.getTime();
  return result;
}
function caption(overrides = {}) {
  return {
    providerEventId: randomUUID(),
    role: "user",
    text: "A sunny room.",
    startMs: 100,
    endMs: 300,
    ...overrides,
  };
}
async function append(voiceId, overrides = {}) {
  return repository.appendVoiceTranscript(
    conversationId,
    voiceId,
    caption(overrides),
  );
}
async function storedConversation() {
  return database.conversation.findUniqueOrThrow({
    where: { id: conversationId },
  });
}

test("voice reservations stay scoped and idempotent beyond ten reconnects", async () => {
  const voiceId = randomUUID();
  const first = await reserve(voiceId);
  assert.equal(first.created, true);
  assert.equal(first.session.status, "starting");
  assert.equal(first.session.leaseExpiresAt.getTime(), clock + 45000);
  assert.deepEqual(await reserve(voiceId), {
    session: first.session,
    created: false,
  });
  await assert.rejects(reserve(voiceId, randomUUID()), { status: 409 });
  await assert.rejects(reserve(), { status: 409 });
  assert.equal((await storedConversation()).revision, 1);
  await repository.closeVoiceSession(conversationId, voiceId, clientId);
  assert.equal((await reserve(voiceId)).created, false);
  assert.equal((await reserve(voiceId)).session.status, "closed");
  for (let count = 1; count < 12; count++) {
    clock++;
    const { session } = await reserve();
    await repository.closeVoiceSession(conversationId, session.id, clientId);
  }
  assert.equal((await reserve()).created, true);
});

test("voice cannot overlap a text reply or start after the chat ends", async () => {
  await database.conversation.update({
    where: { id: conversationId },
    data: { pendingRequestId: randomUUID() },
  });
  await assert.rejects(reserve(), { status: 409 });
  await database.conversation.update({
    where: { id: conversationId },
    data: { pendingRequestId: null, status: "ended" },
  });
  await assert.rejects(reserve(), { status: 409 });
  assert.equal(await database.voiceSession.count(), 0);
});

test("simultaneous reservations create only one active voice connection", async () => {
  const results = await Promise.allSettled([reserve(), reserve()]);
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  assert.equal(
    results.find((result) => result.status === "rejected").reason.status,
    409,
  );
  assert.equal(await database.voiceSession.count(), 1);
});

test("the database prevents a second active session even outside the repository", async () => {
  await reserve();
  await assert.rejects(
    database.voiceSession.create({
      data: {
        id: randomUUID(),
        conversationId,
        clientId,
        status: "active",
        leaseExpiresAt: new Date(clock + 45000),
      },
    }),
    { code: "P2002" },
  );
});

test("two servers racing for the fiftieth fleet slot admit exactly one caller", async () => {
  const peer = load();
  const chats = Array.from({ length: 50 }, () => randomUUID());
  const shop = "hd-dev-single.myshopify.com";
  const origin = `https://${shop}`;
  const romanProfileId = await createTestShopperProfile(database, shop, origin);
  await database.conversation.createMany({
    data: chats.map((id) => ({
      id,
      shop,
      origin,
      ...(id === chats[0] && { romanProfileId }),
      credentialHash: randomUUID(),
      credentialExpiresAt: new Date(clock + 86_400_000),
    })),
  });
  await database.voiceSession.createMany({
    data: chats.slice(1).map((id) => ({
      id: randomUUID(), conversationId: id, clientId,
      ownerId: repository.voiceOwnerId, leaseExpiresAt: new Date(clock + 45_000),
    })),
  });
  const competing = [
    [repository, conversationId],
    [peer, chats[0]],
  ];
  const results = await Promise.allSettled(competing.map(([instance, id]) =>
    instance.reserveVoiceSession(id, { voiceId: randomUUID(), clientId })));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.find((result) => result.status === "rejected").reason.status, 429);
  assert.equal(await database.voiceSession.count(), 50);
});

test("replicas admit one simultaneous voice call per shopper profile across chats", async () => {
  const current = await storedConversation();
  const other = await database.conversation.create({
    data: {
      id: randomUUID(), shop: current.shop, origin: current.origin, romanProfileId: current.romanProfileId,
      credentialHash: randomUUID(), credentialExpiresAt: current.credentialExpiresAt,
    },
  });
  const peer = load();
  const results = await Promise.allSettled([
    reserve(),
    peer.reserveVoiceSession(other.id, { voiceId: randomUUID(), clientId }),
  ]);
  assert.equal(results.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.equal(results.find((entry) => entry.status === "rejected").reason.status, 429);
  assert.equal(await database.voiceSession.count(), 1);
});

test("one shop cannot occupy the slots reserved for another installed shop", async () => {
  const current = await storedConversation();
  const otherShop = "hd-dev-multi.myshopify.com";
  const otherOrigin = "https://" + otherShop;
  const installation = await database.session.create({
    data: {
      id: "offline_" + otherShop, shop: otherShop, state: "", scope: "write_app_proxy",
      accessToken: "synthetic-test-token",
    },
  });
  try {
    const occupied = Array.from({ length: 45 }, () => ({
      id: randomUUID(), shop: current.shop, origin: current.origin,
      credentialHash: randomUUID(), credentialExpiresAt: current.credentialExpiresAt,
    }));
    await database.conversation.createMany({ data: occupied });
    await database.voiceSession.createMany({
      data: occupied.map(({ id }) => ({
        id: randomUUID(), conversationId: id, clientId, ownerId: repository.voiceOwnerId,
        leaseExpiresAt: new Date(clock + 45_000),
      })),
    });
    await assert.rejects(reserve(), { status: 429 });
    const romanProfileId = await createTestShopperProfile(database, otherShop, otherOrigin);
    const other = await database.conversation.create({
      data: {
        id: randomUUID(), shop: otherShop, origin: otherOrigin, romanProfileId,
        credentialHash: randomUUID(), credentialExpiresAt: current.credentialExpiresAt,
      },
    });
    assert.equal((await load().reserveVoiceSession(other.id, { voiceId: randomUUID(), clientId })).created, true);
    await assert.rejects(reserve(), { status: 429 });
  } finally {
    await database.session.delete({ where: { id: installation.id } });
  }
});

test("cancel before start persists a terminal request and prevents late provider reservation", async () => {
  const voiceId = randomUUID();
  const cancelled = await repository.cancelVoiceSession(
    conversationId,
    voiceId,
    clientId,
  );
  assert.equal(cancelled.status, "closed");
  assert.equal(cancelled.providerId, null);
  assert.equal(cancelled.closedAt.getTime(), clock);
  assert.deepEqual(
    await repository.cancelVoiceSession(conversationId, voiceId, clientId),
    cancelled,
  );
  assert.deepEqual(await reserve(voiceId), {
    session: cancelled,
    created: false,
  });
  assert.equal((await storedConversation()).revision, 1);
  assert.equal(await database.voiceSession.count(), 1);
  await assert.rejects(
    repository.activateVoiceSession(
      conversationId,
      voiceId,
      clientId,
      "provider_1",
    ),
    { status: 409 },
  );
});

test("concurrent start and cancel converge on one closed session in either order", async () => {
  for (const cancelFirst of [false, true]) {
    const voiceId = randomUUID();
    const start = () => reserve(voiceId);
    const cancel = () =>
      repository.cancelVoiceSession(conversationId, voiceId, clientId);
    await Promise.all(cancelFirst ? [cancel(), start()] : [start(), cancel()]);
    const row = await database.voiceSession.findUniqueOrThrow({
      where: { id: voiceId },
    });
    assert.equal(row.status, "closed");
    assert.equal(row.providerId, null);
    assert.equal((await reserve(voiceId)).created, false);
  }
  assert.equal(await database.voiceSession.count(), 2);
});

test("cancellation is scoped and tombstones cannot hide another active session", async () => {
  const { session } = await reserve();
  await assert.rejects(
    repository.cancelVoiceSession(conversationId, session.id, randomUUID()),
    { status: 404 },
  );
  await assert.rejects(
    repository.cancelVoiceSession(randomUUID(), session.id, clientId),
    { status: 404 },
  );
  clock++;
  await repository.cancelVoiceSession(conversationId, randomUUID(), clientId);
  assert.equal((await repository.getVoiceState(conversationId)).id, session.id);
  assert.equal(
    (await repository.getVoiceState(conversationId)).status,
    "starting",
  );
  await assert.rejects(reserve(), { status: 409 });
});

test("stop-before-start receipts stay bounded across replicas without losing existing cancellations", async () => {
  const { session: started } = await reserve();
  for (let index = 0; index < 15; index++)
    await repository.cancelVoiceSession(conversationId, randomUUID(), clientId);
  const contenders = [repository, load()];
  const outcomes = await Promise.allSettled(contenders.map((instance) =>
    instance.cancelVoiceSession(conversationId, randomUUID(), clientId)));
  const accepted = outcomes.filter(({ status }) => status === "fulfilled");
  assert.equal(accepted.length, 1);
  assert.equal(outcomes.find(({ status }) => status === "rejected").reason.status, 429);

  const cancelled = accepted[0].value;
  assert.deepEqual(await repository.cancelVoiceSession(conversationId, cancelled.id, clientId), cancelled);
  assert.equal((await reserve(cancelled.id)).created, false);
  assert.equal((await repository.cancelVoiceSession(conversationId, started.id, clientId)).status, "closed");
  await assert.rejects(reserve(), { status: 429 });
  assert.equal(await database.voiceSession.count(), 17);
});

test("ending chat permits existing voice cancellation but rejects unknown new tombstones", async () => {
  const { session } = await reserve();
  await database.conversation.update({
    where: { id: conversationId },
    data: { status: "ended" },
  });
  assert.equal(
    (await repository.cancelVoiceSession(conversationId, session.id, clientId))
      .status,
    "closed",
  );
  await assert.rejects(
    repository.cancelVoiceSession(conversationId, randomUUID(), clientId),
    { status: 409 },
  );
  assert.equal(await database.voiceSession.count(), 1);
});

test("provider activation and browser heartbeat retain exact ownership", async () => {
  const { session } = await reserve();
  for (const wrong of [randomUUID(), "invalid"]) {
    await assert.rejects(
      repository.activateVoiceSession(
        conversationId,
        session.id,
        wrong,
        "provider_1",
      ),
    );
    await assert.rejects(
      repository.heartbeatVoiceSession(conversationId, session.id, wrong),
    );
    await assert.rejects(
      repository.closeVoiceSession(conversationId, session.id, wrong),
    );
  }
  await assert.rejects(
    repository.activateVoiceSession(
      randomUUID(),
      session.id,
      clientId,
      "provider_1",
    ),
    { status: 404 },
  );
  const active = await repository.activateVoiceSession(
    conversationId,
    session.id,
    clientId,
    "provider_1",
  );
  assert.equal(active.status, "active");
  assert.equal(active.providerId, "provider_1");
  assert.deepEqual(
    await repository.activateVoiceSession(
      conversationId,
      session.id,
      clientId,
      "provider_1",
    ),
    active,
  );
  await assert.rejects(
    repository.activateVoiceSession(
      conversationId,
      session.id,
      clientId,
      "provider_2",
    ),
    { status: 409 },
  );
  clock += 20000;
  const renewed = await repository.heartbeatVoiceSession(
    conversationId,
    session.id,
    clientId,
  );
  assert.equal(renewed.leaseExpiresAt.getTime(), clock + 45000);
  assert.equal((await storedConversation()).revision, 2);
});

test("an expired heartbeat cannot revive voice, and terminal failure remains visible", async () => {
  const { session } = await reserve();
  clock += 45000;
  await assert.rejects(
    repository.heartbeatVoiceSession(conversationId, session.id, clientId),
    { status: 409 },
  );
  const ended = await repository.getVoiceState(conversationId);
  assert.equal(ended.status, "failed");
  assert.equal(ended.closedAt.getTime(), clock);
  assert.match(ended.error, /disconnected/);
  assert.equal((await storedConversation()).revision, 2);
  assert.equal((await reserve(session.id)).session.status, "failed");
  clock++;
  assert.equal((await reserve()).created, true);
});

test("voice lease renewal cannot exceed the reserved connection lifetime", async () => {
  const { session } = await reserve();
  const cutoff = session.createdAt.getTime() + 2 * 60 * 60 * 1_000;
  clock = cutoff - 1_000;
  await database.voiceSession.update({ where: { id: session.id }, data: { leaseExpiresAt: new Date(cutoff) } });
  const renewed = await repository.heartbeatVoiceSession(conversationId, session.id, clientId);
  assert.equal(renewed.leaseExpiresAt.getTime(), cutoff);
  clock = cutoff;
  await assert.rejects(repository.heartbeatVoiceSession(conversationId, session.id, clientId), { status: 409 });
});

test("a healthy heartbeat checks quota under its chat lock and renews with one update", async () => {
  const { session } = await reserve();
  clock += 20000;
  const statements = [];
  queryCapture = statements;
  try {
    const renewed = await repository.heartbeatVoiceSession(
      conversationId,
      session.id,
      clientId,
    );
    assert.equal(renewed.leaseExpiresAt.getTime(), clock + 45000);
  } finally {
    queryCapture = undefined;
  }
  const queries = statements.map((sql) => sql.trimStart())
    .filter((sql) => /^(SELECT|UPDATE)\b/i.test(sql));
  assert.match(queries[0], /^SELECT\b.*\bUPDLOCK\b.*\bWHERE\b.*\bid\b/is);
  const updates = queries.filter((sql) => /^UPDATE\b/i.test(sql));
  assert.equal(updates.length, 1, statements.join("\n"));
  assert.match(updates[0], /UPDATE .*\[VoiceSession\].*OUTPUT\s+INSERTED\.\*.*\[ownerId\]/is);
});

test("only the socket owner can renew a healthy lease after a peer starts", async () => {
  const { session } = await reserve();
  clock++;
  const peer = load();
  await assert.rejects(peer.heartbeatVoiceSession(conversationId, session.id, clientId), { status: 409 });
  assert.equal((await peer.getVoiceState(conversationId)).status, "starting");
  const renewed = await repository.heartbeatVoiceSession(conversationId, session.id, clientId);
  assert.equal(renewed.leaseExpiresAt.getTime(), clock + repository.VOICE_LEASE_MS);
});

test("heartbeats renew active sessions beyond ten minutes without changing their identity", async () => {
  const start = clock;
  const { session } = await reserve();
  for (let tick = 1; tick <= 61; tick++) {
    clock = start + tick * 20000;
    await repository.heartbeatVoiceSession(
      conversationId,
      session.id,
      clientId,
    );
  }
  assert.equal(
    (await repository.getVoiceState(conversationId)).leaseExpiresAt.getTime(),
    clock + 45000,
  );
  assert.equal((await repository.getVoiceState(conversationId)).id, session.id);
  await append(session.id, { startMs: 1_200_000, endMs: 1_201_000 });
  assert.equal(await database.voiceTranscript.count(), 1);
});

test("another server recovers the expired connection without erasing transcript or replaying start", async () => {
  const { session } = await reserve();
  const recorded = await append(session.id);
  clock++;
  const restarted = load();
  assert.equal((await restarted.getVoiceState(conversationId)).status, "starting");
  clock += repository.VOICE_LEASE_MS;
  assert.equal(
    (await restarted.getVoiceState(conversationId)).status,
    "failed",
  );
  assert.deepEqual(await restarted.listVoiceTranscripts(conversationId), [
    recorded,
  ]);
  assert.equal(
    (
      await restarted.reserveVoiceSession(conversationId, {
        voiceId: session.id,
        clientId,
      })
    ).created,
    false,
  );
});

test("exact captions deduplicate once and share the conversation's global sequence", async () => {
  await database.conversation.update({
    where: { id: conversationId },
    data: { nextSequence: 7 },
  });
  const { session } = await reserve();
  const input = caption({ text: "  Exact provider text. " });
  const statements = [];
  queryCapture = statements;
  let first;
  try {
    first = await repository.appendVoiceTranscript(conversationId, session.id, input);
  } finally {
    queryCapture = undefined;
  }
  const conversationSql = statements.map((sql) => sql.trimStart())
    .filter((sql) => /^(SELECT|UPDATE)\b/i.test(sql) && sql.includes("[dbo].[Conversation]"));
  assert.equal(conversationSql.length, 3, statements.join("\n"));
  assert.match(conversationSql[0], /^SELECT\b.*\bUPDLOCK\b/is);
  assert.ok(conversationSql.every((sql) => !sql.includes("memoJson")));
  assert.equal(first.sequence, 7);
  assert.equal(first.text, input.text);
  assert.equal(first.providerEventId, input.providerEventId);
  assert.deepEqual(
    await repository.appendVoiceTranscript(conversationId, session.id, input),
    first,
  );
  assert.equal((await storedConversation()).nextSequence, 8);
  assert.equal((await storedConversation()).revision, 2);
  await assert.rejects(
    repository.appendVoiceTranscript(conversationId, session.id, {
      ...input,
      text: "Changed",
    }),
    { status: 409 },
  );
  await database.conversationMessage.create({
    data: {
      id: randomUUID(),
      conversationId,
      requestId: randomUUID(),
      sequence: 8,
      role: "context",
      status: "complete",
      partsJson: "[]",
    },
  });
  await database.conversation.update({
    where: { id: conversationId },
    data: { nextSequence: 9 },
  });
  const second = await append(session.id, { role: "assistant" });
  assert.equal(second.sequence, 9);
  assert.deepEqual(await repository.listVoiceTranscripts(conversationId), [
    first,
    second,
  ]);
  assert.deepEqual(await repository.listVoiceTranscripts(randomUUID()), []);
});

test("close is terminal and idempotent; neither late captions nor a late activation can revive it", async () => {
  const { session } = await reserve();
  const input = caption();
  await repository.appendVoiceTranscript(conversationId, session.id, input);
  const closed = await repository.closeVoiceSession(
    conversationId,
    session.id,
    clientId,
  );
  assert.deepEqual(
    await repository.closeVoiceSession(conversationId, session.id, clientId, {
      status: "failed",
      error: "late failure",
    }),
    closed,
  );
  await assert.rejects(
    repository.appendVoiceTranscript(conversationId, session.id, input),
    { status: 409 },
  );
  await assert.rejects(
    repository.activateVoiceSession(
      conversationId,
      session.id,
      clientId,
      "provider_1",
    ),
    { status: 409 },
  );
  assert.equal(await database.voiceTranscript.count(), 1);
  assert.equal((await storedConversation()).revision, 3);
});

test("ended conversations and another conversation's voice reject captions", async () => {
  const { session } = await reserve();
  await assert.rejects(
    repository.appendVoiceTranscript(randomUUID(), session.id, caption()),
    { status: 404 },
  );
  await database.conversation.update({
    where: { id: conversationId },
    data: { status: "ended" },
  });
  await assert.rejects(append(session.id), { status: 409 });
  await repository.closeVoiceSession(conversationId, session.id, clientId);
  assert.equal(await database.voiceTranscript.count(), 0);
});

test("caption validation rejects malformed or oversized provider payloads", async () => {
  const { session } = await reserve();
  for (const value of [
    null,
    [],
    {},
    caption({ extra: true }),
    caption({ text: "" }),
    caption({ text: "x".repeat(2001) }),
    caption({ role: "system" }),
    caption({ startMs: -1 }),
    caption({ startMs: NaN }),
    caption({ endMs: Infinity }),
    caption({ endMs: 99 }),
    caption({ endMs: Number.MAX_SAFE_INTEGER + 1 }),
    caption({ providerEventId: " " }),
    caption({ providerEventId: "x".repeat(201) }),
  ]) {
    await assert.rejects(
      repository.appendVoiceTranscript(conversationId, session.id, value),
      { status: 400 },
    );
  }
  assert.equal(await database.voiceTranscript.count(), 0);
});

test("voice captions continue beyond 1200 fragments without overwriting existing records", async () => {
  const { session } = await reserve();
  await database.voiceTranscript.createMany({
    data: Array.from({ length: 1200 }, (_, sequence) => ({
      id: randomUUID(),
      voiceId: session.id,
      conversationId,
      providerEventId: `caption_${sequence}`,
      sequence,
      role: "user",
      text: "a",
      startMs: 0,
      endMs: 1,
    })),
  });
  await database.conversation.update({
    where: { id: conversationId },
    data: { nextSequence: 1200 },
  });
  await append(session.id);
  assert.equal(await database.voiceTranscript.count(), 1201);
  assert.equal((await storedConversation()).nextSequence, 1201);
});

test("voice captions continue beyond 60000 total characters while each event remains bounded", async () => {
  const { session } = await reserve();
  for (let index = 0; index < 30; index++)
    await append(session.id, { text: "a".repeat(2000) });
  await append(session.id);
  assert.equal(await database.voiceTranscript.count(), 31);
});

test("reconnecting keeps prior captions while accepting further history", async () => {
  const { session } = await reserve();
  for (let index = 0; index < 30; index++)
    await append(session.id, { text: "a".repeat(2000) });
  await repository.closeVoiceSession(conversationId, session.id, clientId);
  clock++;
  const next = await reserve();
  await append(next.session.id);
  assert.equal(await database.voiceTranscript.count(), 31);
});

test("provider captions preserve whitespace and fractional timestamps exactly", async () => {
  const { session } = await reserve();
  const input = caption({ text: " ", startMs: 1.25, endMs: 2.75 });
  const stored = await repository.appendVoiceTranscript(
    conversationId,
    session.id,
    input,
  );
  assert.equal(stored.text, " ");
  assert.equal(stored.startMs, 1.25);
  assert.equal(stored.endMs, 2.75);
  assert.deepEqual(await repository.listVoiceTranscripts(conversationId), [
    stored,
  ]);
});

test("caption projection keeps exact fragments, stable IDs and conversational boundaries", () => {
  const { groupVoiceTranscript } = load(projectionBundle);
  const voiceId = randomUUID();
  const fragment = (sequence, overrides = {}) => ({
    id: `row-${sequence}`,
    voiceId,
    providerEventId: `event-${sequence}`,
    sequence,
    role: "user",
    text: "hello",
    startMs: sequence * 100,
    endMs: sequence * 100 + 200,
    createdAt: new Date().toISOString(),
    ...overrides,
  });
  const first = fragment(0, { text: "Hello " });
  const next = fragment(1, { text: "there" });
  const otherSpeaker = fragment(2, { role: "assistant" });
  const interruptedByJourney = fragment(4, { role: "assistant" });
  const differentSession = fragment(5, { voiceId: randomUUID() });
  const gap = fragment(6, {
    voiceId: differentSession.voiceId,
    startMs: 10000,
    endMs: 11000,
  });
  const input = [
    first,
    next,
    otherSpeaker,
    interruptedByJourney,
    differentSession,
    gap,
  ];
  const result = groupVoiceTranscript([...input].reverse());
  assert.equal(result.length, 5);
  assert.equal(result[0].id, first.id);
  assert.equal(result[0].text, "Hello there");
  assert.deepEqual(result[0].fragments, [first, next]);
  assert.equal(first.text, "Hello ");
  assert.equal(next.text, "there");
  assert.equal(
    groupVoiceTranscript([
      fragment(0, { text: "black" }),
      fragment(1, { text: "out" }),
    ])[0].text,
    "blackout",
  );
  assert.equal(groupVoiceTranscript([first])[0].id, result[0].id);
  assert.equal(result[1].role, "assistant");
  assert.equal(result[2].sequence, 4);
});

async function lifecycleEvents() {
  return (
    await database.conversationMessage.findMany({
      orderBy: { sequence: "asc" },
    })
  ).map((row) => ({ ...row, part: JSON.parse(row.partsJson)[0] }));
}

test("only a ready active owner creates a single durable start and ordered end", async () => {
  const { session } = await reserve();
  await assert.rejects(
    repository.markVoiceStarted(conversationId, session.id, clientId),
    { status: 409 },
  );
  assert.deepEqual(await lifecycleEvents(), []);
  await repository.activateVoiceSession(
    conversationId,
    session.id,
    clientId,
    "provider-fixture",
  );
  assert.deepEqual(
    await lifecycleEvents(),
    [],
    "provider creation alone is not browser readiness",
  );
  await assert.rejects(
    repository.markVoiceStarted(conversationId, session.id, randomUUID()),
    { status: 404 },
  );
  await Promise.all([
    repository.markVoiceStarted(conversationId, session.id, clientId),
    repository.markVoiceStarted(conversationId, session.id, clientId),
  ]);
  await append(session.id);
  await repository.closeVoiceSession(conversationId, session.id, clientId);
  const events = await lifecycleEvents();
  assert.deepEqual(
    events.map((row) => row.part.event),
    ["started", "ended"],
  );
  assert.deepEqual(
    events.map((row) => row.sequence),
    [0, 2],
  );
  assert.ok(
    events.every((row) => row.role === "context" && row.status === "complete"),
  );
  assert.ok(events.every((row) => row.part.voiceId === session.id));
  const before = await storedConversation();
  await repository.cancelVoiceSession(conversationId, session.id, clientId);
  await repository.closeVoiceSession(conversationId, session.id, clientId, {
    status: "failed",
  });
  assert.deepEqual(await lifecycleEvents(), events);
  assert.deepEqual(await storedConversation(), before);
  await assert.rejects(
    repository.markVoiceStarted(conversationId, session.id, clientId),
    { status: 409 },
  );
});

for (const connected of [false, true]) {
  for (const outcome of ["failure", "expiry", "restart"]) {
    test(`${outcome} records disconnection only after an actual ready start (${connected})`, async () => {
      const { session } = await reserve();
      await repository.activateVoiceSession(
        conversationId,
        session.id,
        clientId,
        "provider-fixture",
      );
      if (connected)
        await repository.markVoiceStarted(conversationId, session.id, clientId);
      if (outcome === "failure")
        await repository.closeVoiceSession(
          conversationId,
          session.id,
          clientId,
          { status: "failed", error: "Connection lost" },
        );
      else {
        clock += repository.VOICE_LEASE_MS;
        if (outcome === "restart") repository = load();
        await repository.recoverVoiceSessions(conversationId);
      }
      const rows = await lifecycleEvents();
      assert.deepEqual(
        rows.map((row) => row.part.event),
        connected ? ["started", "disconnected"] : [],
      );
      assert.equal(
        (await repository.getVoiceState(conversationId)).status,
        "failed",
      );
      await repository.recoverVoiceSessions(conversationId);
      assert.deepEqual(await lifecycleEvents(), rows);
    });
  }
}

test("a cancelled reservation has no false lifecycle entries", async () => {
  const voiceId = randomUUID();
  await repository.cancelVoiceSession(conversationId, voiceId, clientId);
  await repository.closeVoiceSession(conversationId, voiceId, clientId);
  assert.deepEqual(await lifecycleEvents(), []);
});
