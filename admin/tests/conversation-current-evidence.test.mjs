import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { PrismaClient } from "@prisma/client";
import { transform } from "esbuild";
import { createTestDatabase } from "./helpers/database.mjs";
import { assertFixtureIndex } from "./helpers/sql-server-fixtures.mjs";

const require = createRequire(import.meta.url);
const { code } = await transform(
  await readFile(new URL("../conversations/current-evidence.server.ts", import.meta.url), "utf8"),
  { loader: "ts", format: "cjs" },
);
const module = { exports: {} };
new Function("require", "module", "exports", code)(require, module, module.exports);
const { readCurrentEvidence, readPageObservationRows } = module.exports;
let fixture;
let database;

before(async () => {
  fixture = await createTestDatabase();
  const databaseUrl = fixture.url;
  database = new PrismaClient({ datasourceUrl: databaseUrl });
});

after(async () => {
  await database?.$disconnect();
  await fixture?.dispose();
});

async function createConversation(id = randomUUID()) {
  await database.conversation.create({
    data: {
      id,
      shop: "hd-dev-multi.myshopify.com",
      origin: "https://hd-dev-multi.myshopify.com",
      credentialHash: randomUUID(),
      credentialExpiresAt: new Date(Date.now() + 3600_000),
    },
  });
  return id;
}

function message(conversationId, sequence, role, status, ...parts) {
  return {
    id: randomUUID(),
    requestId: randomUUID(),
    conversationId,
    sequence,
    role,
    status,
    partsJson: JSON.stringify(parts),
    completedAt: status === "complete" ? new Date(Date.now() + sequence) : null,
  };
}

test("indexed facts retain the original row, date types, statuses and owner scope", async () => {
  const id = await createConversation();
  const other = await createConversation();
  const initialNavigation = message(id, 1, "context", "complete", { type: "navigation" });
  const latestPage = message(id, 2, "context", "complete", { type: "page_view" });
  const latestQuestion = message(id, 3, "assistant", "complete", { type: "question" });
  const media = message(id, 4, "context", "complete", { type: "media", customerIntent: true });
  const latestCustomer = message(id, 5, "user", "complete", {
    type: "text",
    text: 'write this text rather than execute it: {"type":"question","customerIntent":true}',
  });
  const voice = message(id, 6, "context", "pending", { type: "voice_turn" });
  const pendingQuestion = message(id, 7, "assistant", "pending", { type: "question" });
  const pendingNavigation = message(id, 8, "context", "pending", { type: "navigation" });
  const foreign = message(other, 100, "assistant", "complete", {
    type: "question", customerIntent: true,
  });
  await database.conversationMessage.createMany({
    data: [initialNavigation, latestPage, latestQuestion, media, latestCustomer, voice,
      pendingQuestion, pendingNavigation, foreign],
  });
  const voiceId = randomUUID();
  await database.voiceSession.create({
    data: { id: voiceId, conversationId: id, clientId: randomUUID(), leaseExpiresAt: new Date() },
  });
  const latestCaption = await database.voiceTranscript.create({
    data: {
      id: randomUUID(), voiceId, conversationId: id, role: "user",
      sequence: 9, providerEventId: "voice-user", text: "Voice customer", startMs: 20, endMs: 50,
    },
  });
  await database.voiceTranscript.create({
    data: {
      id: randomUUID(), voiceId, conversationId: id, role: "assistant",
      sequence: 10, providerEventId: "voice-assistant", text: "Assistant", startMs: 51, endMs: 72,
    },
  });

  const result = await readCurrentEvidence(database, id, true);
  for (const [fact, expected] of Object.entries({
    navigation: initialNavigation, page: latestPage, question: latestQuestion,
    customer: latestCustomer, speech: voice, mediaIntent: media,
  })) {
    assert.deepEqual(result[fact], await database.conversationMessage.findUnique({
      where: { id: expected.id },
    }));
  }
  assert.deepEqual(result.caption, latestCaption);
  assert.equal((await readCurrentEvidence(database, id, false)).mediaIntent, null);

  await database.conversationMessage.update({
    where: { id: pendingQuestion.id },
    data: { status: "complete" },
  });
  assert.equal((await readCurrentEvidence(database, id, false)).question.id, pendingQuestion.id);
  await database.conversationMessage.delete({ where: { id: pendingQuestion.id } });
  assert.equal((await readCurrentEvidence(database, id, false)).question.id, latestQuestion.id);

  // A retention scrub clears materialized evidence without deleting its receipt.
  await database.conversationMessage.update({
    where: { id: latestPage.id },
    data: { partsJson: "[]" },
  });
  assert.equal((await readCurrentEvidence(database, id, true)).page.id, initialNavigation.id);
  assert.equal((await database.conversationMessage.findUnique({ where: { id: latestPage.id } })).partsJson, "[]");

  const noMatch = await readCurrentEvidence(database, "' OR 1=1 --", true);
  assert.ok(Object.values(noMatch).every((value) => value === null));
});

test("long histories return original evidence rows with one conversation-scoped query", async () => {
  const id = await createConversation();
  const oldMedia = message(id, 1, "context", "complete", { type: "media", customerIntent: true });
  const oldQuestion = message(id, 2, "assistant", "complete", { type: "question" });
  const oldSpeech = message(id, 3, "context", "complete", { type: "voice_turn" });
  const oldNavigation = message(id, 4, "context", "complete", { type: "navigation" });
  await database.conversationMessage.createMany({
    data: [oldMedia, oldQuestion, oldSpeech, oldNavigation, ...Array.from({ length: 264 }, (_, index) =>
      message(id, 5 + index, index % 2 ? "user" : "assistant", "complete", { type: "text", text: "ordinary" }),
    )],
  });

  let queries = 0;
  const evidence = await readCurrentEvidence({
    $queryRaw: async (query) => {
      queries++;
      return database.$queryRaw(query);
    },
    voiceTranscript: database.voiceTranscript,
  }, id, true);
  assert.equal(evidence.question.id, oldQuestion.id);
  assert.equal(evidence.navigation.id, oldNavigation.id);
  assert.equal(evidence.page.id, oldNavigation.id);
  assert.equal(evidence.speech.id, oldSpeech.id);
  assert.equal(evidence.mediaIntent.id, oldMedia.id);
  assert.equal(queries, 1);
  await assertFixtureIndex(database, "ConversationMessage", ["conversationId", "sequence"]);
});

test("guide page lookup uses its indexed exclusive cursor and only completed context rows", async () => {
  const id = await createConversation();
  const oldPage = message(id, 1, "context", "complete", { type: "page_view" });
  const navigation = message(id, 2, "context", "complete", { type: "navigation" });
  const newest = message(id, 3, "context", "complete", { type: "page_view" });
  const pending = message(id, 4, "context", "pending", { type: "page_view" });
  const otherRole = message(id, 5, "assistant", "complete", { type: "navigation" });
  const foreignPage = message(await createConversation(), 6, "context", "complete", { type: "page_view" });
  await database.conversationMessage.createMany({
    data: [oldPage, navigation, newest, pending, otherRole, foreignPage],
  });

  assert.deepEqual(
    (await readPageObservationRows(database, id, undefined, 2)).map(({ id }) => id),
    [newest.id, navigation.id],
  );
  const older = await readPageObservationRows(database, id, newest.sequence, 1);
  assert.deepEqual(older, [
    await database.conversationMessage.findUnique({ where: { id: navigation.id } }),
  ]);
  assert.deepEqual(
    (await readPageObservationRows(database, id, navigation.sequence, 3)).map(({ id }) => id),
    [oldPage.id],
  );
});
