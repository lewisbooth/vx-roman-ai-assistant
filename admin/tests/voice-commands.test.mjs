import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestDatabase } from "./helpers/database.mjs";

const bundle = await build({
  stdin: {
    contents:
      'export * from "./admin/voice/commands.server.ts"; export { QuotaError } from "./admin/conversations/errors.server.ts";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["@prisma/client"],
});
const require = createRequire(import.meta.url);
function load(client) {
  const previous = global.prismaGlobal;
  global.prismaGlobal = client;
  try {
    const module = { exports: {} };
    new Function("require", "module", "exports", bundle.outputFiles[0].text)(
      require,
      module,
      module.exports,
    );
    return module.exports;
  } finally {
    global.prismaGlobal = previous;
  }
}

let fixture, database, other, sender, owner, conversationId, voiceId;
const ownerId = randomUUID();
const clientId = randomUUID();

before(async () => {
  fixture = await createTestDatabase();
  database = new PrismaClient({ datasourceUrl: fixture.url });
  other = new PrismaClient({ datasourceUrl: fixture.url });
});
after(async () => {
  await Promise.all([database?.$disconnect(), other?.$disconnect()]);
  await fixture?.dispose();
});
beforeEach(async () => {
  sender = load(database);
  owner = load(other);
  conversationId = randomUUID();
  voiceId = randomUUID();
  await database.conversation.create({
    data: {
      id: conversationId,
      shop: "test.myshopify.com",
      origin: "https://test.myshopify.com",
      credentialHash: randomUUID(),
      credentialExpiresAt: new Date(Date.now() + 86_400_000),
      voiceSessions: {
        create: {
          id: voiceId,
          clientId,
          ownerId,
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      },
    },
  });
});
function send(control) {
  return sender.dispatchVoiceControl(
    conversationId,
    voiceId,
    clientId,
    control,
  );
}
async function queued(count) {
  for (let i = 0; i < 150; i++) {
    if (
      (await database.voiceCommand.count({
        where: { voiceId, state: "queued" },
      })) === count
    )
      return;
    await delay(20);
  }
  assert.fail(`Expected ${count} queued voice controls`);
}

test("only the live socket owner handles a cross-instance request and the sender removes its SDP receipt", async () => {
  const control = { kind: "start", voice: "marin", offerHash: "abc" };
  const answer = send(control);
  await queued(1);
  const calls = [];
  async function handle(...args) {
    calls.push(args);
    return "v=0\r\n";
  }
  await sender.runVoiceControls(randomUUID(), handle);
  assert.deepEqual(calls, []);
  await owner.runVoiceControls(ownerId, handle);
  assert.equal(await answer, "v=0\r\n");
  await owner.runVoiceControls(ownerId, handle);
  assert.deepEqual(calls, [[conversationId, voiceId, clientId, control]]);
  assert.equal(await database.voiceCommand.count({ where: { voiceId } }), 0);
  await assert.rejects(
    sender.dispatchVoiceControl(conversationId, voiceId, randomUUID(), {
      kind: "heartbeat",
    }),
    { status: 404 },
  );
  await assert.rejects(
    sender.dispatchVoiceControl(randomUUID(), voiceId, clientId, {
      kind: "heartbeat",
    }),
    { status: 404 },
  );
});

test("a full queue reserves a stop, coalesces overlapping stops and processes it during a blocked call", async () => {
  const pending = Array.from({ length: 7 }, () => send({ kind: "heartbeat" }));
  await queued(7);
  await assert.rejects(send({ kind: "ready" }), { status: 429 });
  let finish;
  const blocked = new Promise((resolve) => {
    finish = resolve;
  });
  const handled = [];
  async function handle(_chat, _voice, _client, control) {
    handled.push(control.kind);
    if (control.kind === "stop") finish();
    await blocked;
    return null;
  }
  await owner.runVoiceControls(ownerId, handle);
  assert.equal(handled.length, 7);
  const stops = [send({ kind: "stop" }), send({ kind: "stop" })];
  await queued(1);
  await owner.runVoiceControls(ownerId, handle);
  assert.deepEqual(
    await Promise.all([...pending, ...stops]),
    Array(9).fill(null),
  );
  assert.equal(handled.filter((kind) => kind === "stop").length, 1);
});

test("the receiving node reconstructs a quota refusal and never forwards a provider error body", async () => {
  const quota = assert.rejects(send({ kind: "heartbeat" }), {
    name: "QuotaError",
    status: 429,
    code: "session_spend_limit",
    reason: "session_spend",
  });
  await queued(1);
  await owner.runVoiceControls(ownerId, async () => {
    throw new owner.QuotaError("session_spend");
  });
  await quota;
  const unavailable = assert.rejects(send({ kind: "ready" }), {
    name: "ConversationError",
    status: 503,
    message: "Voice disconnected. Start voice again to reconnect.",
  });
  await queued(1);
  await owner.runVoiceControls(ownerId, async () => {
    throw new Error("private provider body");
  });
  await unavailable;
});

test("a claimed request is never replayed and a lost owner cannot execute new requests after its lease expires", async () => {
  let finish;
  const blocked = new Promise((resolve) => {
    finish = resolve;
  });
  let calls = 0;
  const handle = async () => {
    calls++;
    await blocked;
    return null;
  };
  const pending = send({
    kind: "ready",
    input: { requestId: randomUUID(), text: "private answer" },
  });
  await queued(1);
  await owner.runVoiceControls(ownerId, handle);
  const claimed = await database.voiceCommand.findFirstOrThrow({
    where: { voiceId },
  });
  assert.equal(claimed.state, "running");
  assert.equal(claimed.payload, null);
  await owner.runVoiceControls(ownerId, handle);
  assert.equal(calls, 1);
  const queuedId = (
    await database.voiceCommand.create({
      data: {
        voiceId,
        kind: "ready",
        payload: '{"kind":"ready"}',
        state: "queued",
        expiresAt: new Date(Date.now() + 30_000),
      },
    })
  ).id;
  await database.voiceSession.update({
    where: { id: voiceId },
    data: { leaseExpiresAt: new Date(0) },
  });
  await Promise.all([
    owner.runVoiceControls(ownerId, handle),
    sender.runVoiceControls(randomUUID(), handle),
  ]);
  await assert.rejects(send({ kind: "media" }), { status: 409 });
  assert.equal(calls, 1);
  assert.equal(
    (await database.voiceCommand.findUniqueOrThrow({ where: { id: queuedId } }))
      .state,
    "queued",
  );
  finish();
  assert.equal(await pending, null);
  await database.voiceCommand.update({
    where: { id: queuedId },
    data: { expiresAt: new Date(0) },
  });
  await load(other).purgeExpiredVoiceControls();
  assert.equal(await database.voiceCommand.count({ where: { voiceId } }), 0);
});
