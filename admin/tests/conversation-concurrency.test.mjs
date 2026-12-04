import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import process from "node:process";
import { after, before, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { build } from "esbuild";
import { createTestConversation, createTestDatabase } from "./helpers/database.mjs";

const bundle = await build({
  stdin: {
    contents: `export * from "./admin/conversations/repository.server.ts";
      export { ReplyEventChannel, subscribeReplyEvents } from "./admin/conversations/reply-events.server.ts";
      export { reserveVoiceSession } from "./admin/voice/repository.server.ts";
      export { recordTextSpend } from "./admin/quota/reservation.server.ts";
      export { lockConversationWrite } from "./admin/conversations/transaction.server.ts";`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: ["@prisma/client"],
});

const shop = "hd-dev-multi.myshopify.com";
const origin = `https://${shop}`;
const previousGlobal = global.prismaGlobal;
const previousAppUrl = process.env.SHOPIFY_APP_URL;
let fixture;
let database;
let repository;

before(async () => {
  fixture = await createTestDatabase();
  database = new PrismaClient({ datasourceUrl: fixture.url });
  global.prismaGlobal = database;
  process.env.SHOPIFY_APP_URL = "https://roman.example.test";
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(
    createRequire(import.meta.url), module, module.exports,
  );
  repository = module.exports;
});

after(async () => {
  await database?.$disconnect();
  await fixture?.dispose();
  global.prismaGlobal = previousGlobal;
  if (previousAppUrl === undefined) delete process.env.SHOPIFY_APP_URL;
  else process.env.SHOPIFY_APP_URL = previousAppUrl;
});

const input = () => ({ requestId: randomUUID(), text: "A synthetic chat message." });
const executor = () => ({ clientId: randomUUID(), claimToken: randomBytes(32).toString("base64url") });

test("a different Node process streams drafted, retracted and terminal replies within the shared reader limit", async (t) => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const message = input();
  const { assistantId } = await repository.beginTurn(id, message);
  const owner = new repository.ReplyEventChannel(assistantId);
  t.after(() => owner.finish());
  const source = await build({
    stdin: {
      contents: `export { subscribeReplyEvents } from "./admin/conversations/reply-events.server.ts";
        export { readReplyProgress } from "./admin/conversations/reply-stream-repository.server.ts";`,
      resolveDir: process.cwd(),
    }, bundle: true, write: false,
    format: "cjs", platform: "node", external: ["@prisma/client"],
  });
  const worker = spawn(process.execPath, ["--input-type=commonjs", "-"], {
    env: { ...process.env, DATABASE_URL: fixture.url }, stdio: ["pipe", "ignore", "inherit", "ipc"],
    windowsHide: true,
  });
  t.after(() => worker.kill());
  const exited = once(worker, "exit");
  const frames = on(worker, "message", { signal: AbortSignal.timeout(15_000) });
  t.after(() => frames.return());
  worker.stdin.end(source.outputFiles[0].text + `
    (async () => {
      const stream = await module.exports.subscribeReplyEvents(${JSON.stringify(id)}, new AbortController().signal, () => undefined);
      for await (const bytes of stream) {
        const payload = new TextDecoder().decode(bytes);
        if (!payload.startsWith("data: ")) continue;
        const event = JSON.parse(payload.slice(6));
        process.send(event);
        if (event.type === "refresh") {
          const row = await module.exports.readReplyProgress(${JSON.stringify(id)}, ${JSON.stringify(message.requestId)});
          if (row?.progress) process.send({type:"guides", revision:row.progress.streamRevision, kinds:row.progress.readingGuides});
        }
      }
      process.send({type:"closed"}, () => process.disconnect());
    })().catch(error => { console.error(error); process.exit(1); });
  `);
  const next = async (type) => {
    try {
      for (;;) {
        const { value } = await frames.next();
        if (value[0].type === type) return value[0];
        assert.notEqual(value[0].type, "closed", `Remote stream closed before ${type}`);
      }
    } catch (error) {
      throw new Error(`Remote stream did not deliver ${type}`, { cause: error });
    }
  };
  await next("refresh");
  const drafts = { productIds: [], question: "Which room?", answers: ["Kitchen", "Bedroom"], text: "Some words" };
  owner.updateDraft(drafts);
  assert.deepEqual(await next("draft"), { type: "draft", assistantId, attempt: 1, draft: drafts });
  owner.updateDraft(null);
  assert.deepEqual(await next("draft"), { type: "draft", assistantId, attempt: 2, draft: null });
  owner.guideActivity(1, ["measuring"]);
  assert.deepEqual(await next("guides"), { type: "guides", revision: 1, kinds: ["measuring"] });
  owner.guideActivity(2);
  assert.deepEqual(await next("guides"), { type: "guides", revision: 2 });

  const readers = await Promise.all(Array.from({ length: 3 }, () =>
    repository.subscribeReplyEvents(id, new AbortController().signal, () => owner)));
  t.after(() => Promise.all(readers.map((reader) => reader.cancel())));
  await assert.rejects(repository.subscribeReplyEvents(id, new AbortController().signal, () => owner), { status: 429 });

  await repository.finishTurn(id, assistantId, { text: "Finished", status: "complete" });
  await next("refresh");
  await next("closed");
  assert.equal((await exited)[0], 0);
  assert.equal((await database.conversationMessage.findUniqueOrThrow({ where: { id: assistantId } })).streamStateJson, null);
});

test("concurrent replay claims persist one reply and one browser executor", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const message = input();
  const starts = await Promise.all([
    repository.beginTurn(id, message), repository.beginTurn(id, message),
  ]);
  const owners = starts.filter(({ assistantId }) => assistantId !== null);
  assert.equal(owners.length, 1);
  const [{ assistantId }] = owners;
  assert.equal(await database.conversationMessage.count({ where: { conversationId: id } }), 2);
  await assert.rejects(repository.beginTurn(id, input()), { status: 409 });

  const tool = await repository.createToolInvocation(id, assistantId, {
    providerCallId: randomUUID(), name: "get_cart", arguments: {},
  });
  const executors = [executor(), executor()];
  const claims = await Promise.all(executors.map((claim) => repository.claimToolInvocation(id, tool.id, claim)));
  assert.equal(claims.filter(({ claimed }) => claimed).length, 1);
  const owner = claims.findIndex(({ claimed }) => claimed);
  assert.deepEqual(await repository.claimToolInvocation(id, tool.id, executors[owner]), { claimed: true });
  assert.deepEqual(await repository.claimToolInvocation(id, tool.id, executors[1 - owner]), { claimed: false });
});

test("holding one chat's SQL write lock does not block another chat", async () => {
  const held = await createTestConversation(repository, shop, origin);
  const unrelated = await createTestConversation(repository, shop, origin);
  const acquired = Promise.withResolvers();
  const release = Promise.withResolvers();
  const lock = database.$transaction(async (transaction) => {
    await repository.lockConversationWrite(transaction, held.conversationId);
    acquired.resolve();
    await release.promise;
  });
  try {
    await Promise.race([acquired.promise, lock]);
    const admitted = await repository.beginTurn(unrelated.conversationId, input());
    assert.ok(admitted.assistantId);
  } finally {
    release.resolve();
    await lock;
  }
});

test("text admission and a voice reservation cannot both win for one chat", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const outcomes = await Promise.allSettled([
    repository.beginTurn(id, input()),
    repository.reserveVoiceSession(id, { voiceId: randomUUID(), clientId: randomUUID() }),
  ]);
  assert.equal(outcomes.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(outcomes.find(({ status }) => status === "rejected").reason.status, 409);
  const conversation = await database.conversation.findUniqueOrThrow({ where: { id } });
  const activeVoice = await database.voiceSession.count({ where: { conversationId: id, status: { in: ["starting", "active"] } } });
  assert.equal(Number(conversation.pendingRequestId !== null) + activeVoice, 1);
});

test("ordinary text with a Gallery owner still reserves one contiguous durable turn", async () => {
  const owner = await database.galleryOwner.create({
    data: { id: randomUUID(), shop, origin, tokenHash: randomBytes(32).toString("hex") },
  });
  const { conversationId: id } = await createTestConversation(repository, shop, origin, owner.id);
  const message = input();
  const started = await repository.beginTurn(id, message, undefined, undefined, undefined, (work) => work(), 0);
  const chat = await database.conversation.findUniqueOrThrow({
    where: { id },
    include: { messages: { orderBy: { sequence: "asc" } } },
  });
  assert.equal(chat.galleryOwnerId, owner.id);
  assert.equal(chat.pendingRequestId, message.requestId);
  assert.equal(chat.turnCount, 1);
  assert.equal(chat.revision, 1);
  assert.equal(chat.nextSequence, 2);
  assert.deepEqual(chat.messages.map(({ sequence, requestId, role, status }) =>
    [sequence, requestId, role, status]), [
    [0, message.requestId, "user", "complete"],
    [1, message.requestId, "assistant", "pending"],
  ]);
  assert.equal(started.accepted.assistantId, chat.messages[1].id);
  assert.deepEqual(started.accepted.history.entries.map(({ message: { id } }) => id), chat.messages.map(({ id }) => id));
  const prepared = await started.prepare();
  assert.equal(prepared.current.selectedWindow, null);
  assert.equal(prepared.history.some((entry) => entry.role === "user" && entry.text === message.text), true);
  assert.equal((await repository.beginTurn(id, message)).assistantId, null);
  await assert.rejects(repository.beginTurn(id, { ...message, text: "Changed." }), { status: 400 });
});

test("a text claim waits for active voice but preserves expiry recovery", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const { session: voice } = await repository.reserveVoiceSession(id, { voiceId: randomUUID(), clientId: randomUUID() });
  const message = input();
  await assert.rejects(repository.beginTurn(id, message), {
    status: 409,
    message: "Switch to text before sending a typed message.",
  });
  assert.equal(await database.conversationMessage.count({ where: { conversationId: id } }), 0);
  await database.voiceSession.update({
    where: { id: voice.id },
    data: { leaseExpiresAt: new Date(0) },
  });

  const started = await repository.beginTurn(id, message);
  assert.ok(started.assistantId);
  const expired = await database.voiceSession.findUniqueOrThrow({ where: { id: voice.id } });
  assert.equal(expired.status, "failed");
  assert.equal(expired.closeReason, "transport_lost");
});

test("a pending receipt blocks a new claim even when the head no longer owns it", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  await repository.beginTurn(id, input());
  await database.conversation.update({ where: { id }, data: { pendingRequestId: null } });

  await assert.rejects(repository.beginTurn(id, input()), { status: 409 });
  const chat = await database.conversation.findUniqueOrThrow({ where: { id } });
  assert.equal(chat.pendingRequestId, null);
  assert.equal(chat.turnCount, 1);
  assert.equal(await database.conversationMessage.count({ where: { conversationId: id } }), 2);
});

test("recorded spend allows the crossing turn, then refuses new work without blocking replay or history", async () => {
  const { conversationId: id } = await createTestConversation(repository, shop, origin);
  const message = input();
  const { assistantId, spend } = await repository.beginTurn(id, message);
  await database.$transaction(tx => repository.recordTextSpend(tx, {
    id: assistantId, conversationId: id, sessionId: spend.sessionId, usd: 9.98,
  }));
  await repository.finishTurn(id, assistantId, { text: "Synthetic response.", status: "complete" });
  const crossingMessage = input();
  const crossing = await repository.beginTurn(id, crossingMessage);
  assert.equal(crossing.spend.sessionId, spend.sessionId);
  await database.$transaction(tx => repository.recordTextSpend(tx, {
    id: crossing.assistantId, conversationId: id, sessionId: spend.sessionId, usd: 0.06,
  }));
  await repository.finishTurn(id, crossing.assistantId, { text: "Crossing reply completed.", status: "complete" });
  const before = await repository.getSnapshot(id);
  assert.equal((await repository.beginTurn(id, crossingMessage)).assistantId, null);
  await assert.rejects(repository.beginTurn(id, input()), {
    status: 429, message: "Please come back later to continue using Roman.",
  });
  const after = await repository.getSnapshot(id);
  assert.equal(after.revision, before.revision);
  assert.deepEqual(after.messages, before.messages);
  assert.equal(after.busy, false);
});
