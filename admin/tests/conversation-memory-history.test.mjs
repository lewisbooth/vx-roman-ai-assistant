import assert from "node:assert/strict";
import {Buffer} from "node:buffer";
import {randomUUID} from "node:crypto";
import {mkdtemp, rm} from "node:fs/promises";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import path from "node:path";
import {after, before, test} from "node:test";
import {PrismaClient} from "@prisma/client";
import {build} from "esbuild";
import { migrateTestDatabase } from "./helpers/database.mjs";

const require = createRequire(import.meta.url), previousGlobal = global.prismaGlobal;
const bundle = await build({entryPoints: ["admin/conversations/memory-history.server.ts"], bundle: true, write: false, format: "cjs", platform: "node", external: ["@prisma/client"]});
let directory, database, recall;
before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "roman-memory-history-"));
  const databaseUrl = `file:${path.join(directory, "test.sqlite").replaceAll("\\", "/")}`;
  await migrateTestDatabase(databaseUrl);
  database = new PrismaClient({datasourceUrl: databaseUrl});
  global.prismaGlobal = database;
  const module = {exports: {}};
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(require, module, module.exports);
  recall = module.exports.recallConversationHistory;
});
after(async () => {
  await database?.$disconnect();
  if (directory) await rm(directory, {recursive: true, force: true});
  global.prismaGlobal = previousGlobal;
});
async function conversation() {
  return database.conversation.create({data: {id: randomUUID(), shop: "test.myshopify.com", origin: "https://test.example", credentialHash: randomUUID(), credentialExpiresAt: new Date(Date.now() + 60000)}});
}
async function message(conversationId, sequence, text, role = "assistant") {
  return database.conversationMessage.create({data: {id: randomUUID(), requestId: randomUUID(), conversationId, sequence, role, status: "complete", partsJson: JSON.stringify([{type: "text", text}]), completedAt: new Date()}});
}
async function receipt(conversationId, assistantId, overrides = {}) {
  return database.toolInvocation.create({data: {id: randomUUID(), providerCallId: randomUUID(), conversationId, assistantId, name: "apply_measurements", status: "complete", argumentsJson: JSON.stringify({productPath: "/products/shared-blind"}), resultJson: JSON.stringify({status: "applied", measurements: {width: 550, height: 1150, unit: "mm"}, configuredPrice: "£110.74"}), completedAt: new Date(), ...overrides}});
}
const lookup = (id, beforeSequence = null) => recall(id, {query: "Willow pane", beforeSequence}, new AbortController().signal, 20, true);
const toolEntries = (result) => result.entries.filter((entry) => entry.source.startsWith("tool:"));

test("targeted retrieval preserves original shopper details and paginates the remaining recap matches", async () => {
  const own = await conversation(), foreign = await conversation();
  await message(own.id, 1, "Maple wall or ceiling fixing is still open.", "user");
  await message(own.id, 9, "For Maple, compare the wall track below the picture rail with ceiling fixing.", "user");
  await message(own.id, 13, "The Maple wall can take a track, but ceiling fixing remains an option.", "user");
  await message(foreign.id, 14, "Maple wall source from another conversation.", "user");
  const linked = await message(own.id, 15, "I have kept Maple wall fixing open.");
  const proof = await receipt(own.id, linked.id);
  for (let sequence = 16; sequence <= 28; sequence++)
    await message(own.id, sequence, "Maple wall fixing appears in this recap.");
  const signal = new AbortController().signal;
  const first = await recall(own.id, {query: "Maple wall", beforeSequence: null}, signal, 30, true);
  const sequences = page => page.entries.filter(entry => entry.source.startsWith("message:")).map(entry => entry.sequence);
  assert.ok(sequences(first).includes(9), "the original physical option survives the newer recap density");
  assert.ok(sequences(first).includes(13), "the newer original is retained alongside it");
  assert.ok(!sequences(first).includes(14));
  assert.ok(sequences(first).length <= 12);
  const second = await recall(own.id, { query: "Maple wall", beforeSequence: first.nextBeforeSequence }, signal, 30, false);
  assert.ok(toolEntries(second).some(entry => entry.source === `tool:${proof.id}`));
  assert.ok([...Array(14)].every((_, index) => [...sequences(first), ...sequences(second)].includes(15 + index)),
    "the priority shopper rows do not push the cursor past an unseen matching recap");
});

test("a customer window label recalls confirmed receipts from its exact matched assistant turn without adjacent or foreign expansion", async () => {
  const own = await conversation(), foreign = await conversation();
  const matched = await message(own.id, 4, "Willow pane 2 was entered; purchase remains pending.");
  const applied = await receipt(own.id, matched.id);
  const failed = await receipt(own.id, matched.id, {name: "configure_product", status: "failed", resultJson: null, error: "The option change was not confirmed."});
  await receipt(own.id, matched.id, {name: "ask_question"});
  await receipt(own.id, matched.id, {name: "present_photos"});
  const adjacent = await message(own.id, 5, "The next task uses that same blind.");
  const unrelated = await receipt(own.id, adjacent.id);
  const foreignMatched = await message(foreign.id, 4, "Willow pane private data from another conversation.");
  const foreignReceipt = await receipt(foreign.id, foreignMatched.id);
  const original = await database.toolInvocation.findUniqueOrThrow({where: {id: applied.id}});
  const result = await lookup(own.id);
  assert.equal(result.referenceOnly, true);
  const tools = toolEntries(result);
  assert.deepEqual(new Set(tools.map((entry) => entry.source)), new Set([`tool:${applied.id}`, `tool:${failed.id}`]));
  assert.equal(JSON.parse(tools.find((entry) => entry.source === `tool:${applied.id}`).text).result.status, "applied");
  assert.equal(JSON.parse(tools.find((entry) => entry.source === `tool:${failed.id}`).text).status, "failed");
  assert.ok(result.entries.some((entry) => entry.source === "message:4"));
  assert.doesNotMatch(JSON.stringify(result), new RegExp(`${unrelated.id}|${foreignReceipt.id}|private data|ask_question|present_photos`));
  assert.deepEqual(await database.toolInvocation.findUniqueOrThrow({where: {id: applied.id}}), original);
  assert.deepEqual((await lookup(own.id, 4)).entries, [], "an exclusive history cursor also bounds linked receipts");
  assert.equal(result.nextBeforeSequence, 4);
});

test("matched-turn proof takes priority within the existing eight-receipt and UTF-8 byte limits with deterministic ordering", async () => {
  const own = await conversation();
  const matched = await message(own.id, 1, `Willow pane configured. ${"x".repeat(23000)}`);
  const proof = await receipt(own.id, matched.id, {createdAt: new Date("2026-01-01T00:00:00Z")});
  for (let index = 0; index < 10; index++) {
    const newer = await message(own.id, index + 2, "An unrelated newer setup.");
    await receipt(own.id, newer.id, {createdAt: new Date("2026-02-01T00:00:00Z"), argumentsJson: JSON.stringify({label: "Willow pane", padding: "y".repeat(6000)})});
  }
  const first = await lookup(own.id), second = await lookup(own.id);
  assert.deepEqual(first, second);
  assert.ok(toolEntries(first).some((entry) => entry.source === `tool:${proof.id}`), "newer lexical receipts must not crowd out the exact completion proof");
  assert.ok(toolEntries(first).length <= 8);
  assert.ok(first.entries.reduce((bytes, entry) => bytes + Buffer.byteLength(entry.text, "utf8"), 0) <= 24000);
  assert.deepEqual(first.entries.map((entry) => entry.sequence), first.entries.map((entry) => entry.sequence).sort((a, b) => a - b));
  await assert.rejects(recall(own.id, {query: "Willow pane", beforeSequence: null}, AbortSignal.abort(), 20, true));
});

test("name lookup surfaces the original correction and a separate curtain decision despite repeated later mentions", async () => {
  const own = await conversation();
  await message(own.id, 1, "The Harbour living-room bay has dark walnut trim and faces west.", "user");
  await message(own.id, 3, "I checked the bay: the timber has actually been painted pale chalk-blue, and the sun comes straight in from the east in the morning.", "user");
  await message(own.id, 5, "For the Harbour curtains, I am deciding between straight and curved tracks.", "user");
  await message(own.id, 7, "Leave the actual projection and clearance for that room-side curtain track open until I can measure them.", "user");
  const adjacent = await message(own.id, 8, "We can return to that later.");
  const adjacentReceipt = await receipt(own.id, adjacent.id);
  for (let sequence = 10; sequence <= 42; sequence += 2)
    await message(own.id, sequence, `Harbour bay swatch comparison ${sequence}`, "user");
  await message(own.id, 43, "Which earlier fact did I correct about Harbour bay?", "user");
  await message(own.id, 45, "Harbour bay future customer turn", "user");
  const historical = (query, beforeSequence = null, includeOpening = true) =>
    recall(own.id, {query, beforeSequence}, new AbortController().signal, 43, includeOpening);
  assert.deepEqual((await historical("Harbour bay correct")).entries, []);
  const page = await historical("Harbour bay");
  assert.deepEqual(page.entries.map((entry) => entry.sequence), [1, 3, 5, 7, 28, 30, 32, 34, 36, 38, 40, 42]);
  assert.deepEqual(page.entries.filter((entry) => JSON.parse(entry.text).nearby).map((entry) => entry.sequence), [3, 5, 7]);
  assert.equal(page.nextBeforeSequence, 28);
  assert.doesNotMatch(JSON.stringify(page.entries), new RegExp(adjacentReceipt.id));
  const before = await historical("Harbour bay", page.nextBeforeSequence, false);
  assert.ok(before.entries.some((entry) => entry.sequence === 26), "early context must leave the middle page reachable");
  assert.ok((await historical("Harbour bay", 500)).entries.every((entry) => entry.sequence < 43));
});

test("name lookup preserves the before and after of a correction phrased without the word correct", async () => {
  const own = await conversation();
  await message(own.id, 1, "Guest Suite: I thought direct sun hits the bed after 5 pm.", "user");
  await message(own.id, 3, "I had it backwards: the Guest Suite gets its direct sun from 7 to 9 in the morning. What I saw after 5 was a reflection.", "user");
  for (let sequence = 192; sequence <= 240; sequence += 2)
    await message(own.id, sequence, `Another Guest Suite question about swatches ${sequence}`, "user");
  await message(own.id, 264, "Remind me which earlier fact I corrected about Guest Suite.", "user");
  const signal = new AbortController().signal;
  const page = await recall(own.id, {query: "Guest Suite", beforeSequence: 239}, signal, 264, true);
  assert.deepEqual(page.entries.slice(0, 2).map((entry) => entry.sequence), [1, 3]);
  assert.ok(page.entries.every((entry) => entry.sequence < 239));
  assert.equal(page.entries.length, 12);
  const older = await recall(own.id, {query: "Guest Suite", beforeSequence: page.nextBeforeSequence}, signal, 264, false);
  assert.equal(older.entries.length, 12);
  assert.ok(older.entries.every((entry) => entry.sequence > 3 && entry.sequence < page.nextBeforeSequence));
  assert.equal(older.entries.at(-1).sequence, page.nextBeforeSequence - 2);
});

test("a matched voice advisor context turn recalls its original receipts without expanding customer or neighbouring turns", async () => {
  const own = await conversation();
  const matched = await message(own.id, 14, "Willow pane: the first blind was added; the curtain is still pending.", "context");
  const added = await receipt(own.id, matched.id, {
    name: "add_to_cart",
    resultJson: JSON.stringify({status: "added", quantity: 2, itemKey: "first-blind"}),
  });
  const customer = await message(own.id, 15, "Willow pane is my next window.", "user");
  const customerReceipt = await receipt(own.id, customer.id);
  const adjacent = await message(own.id, 16, "The next blind is still unconfigured.", "context");
  const adjacentReceipt = await receipt(own.id, adjacent.id);
  const result = await lookup(own.id, 16);
  assert.deepEqual(toolEntries(result).map((entry) => entry.source), [`tool:${added.id}`]);
  assert.deepEqual(JSON.parse(toolEntries(result)[0].text).result, {
    status: "added", quantity: 2, itemKey: "first-blind",
  });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(`${customerReceipt.id}|${adjacentReceipt.id}`));
  assert.ok(result.entries.some((entry) => entry.source === "message:14"));
  assert.equal((await lookup(own.id, 14)).entries.length, 0);
});
